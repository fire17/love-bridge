# Love Bridge

שכבת תקשורת מקומית בין אפליקציות לסוכני AI. לקוח אחד יכול לחפש סשן, לבחור יעד מדויק, לשלוח הודעת עמית ולבדוק את מצב המסירה. התהליך הראשי מנהל אינדקס בזיכרון ותור SQLite דרך Unix socket. אין צורך לשנות את קוד ה־harness.

ליבת הניתוב, כללי ההרשאה, הדירוג, המעברים בין מצבי מסירה והחלטות ה־Guide והצימוד כתובים ב־[Love](love/bridge/router.blood). התהליך המקומי מריץ אותם כ־WebAssembly. מתאמי מערכת ההפעלה, השקע והאחסון משתמשים ב־Node.

## התחלה מהירה

```sh
love-bridge start
love-bridge demo
love-bridge status
love-bridge find --live
```

הדמו מפעיל שני לקוחות בתיקייה זמנית. הוא מוצא את Noa לפי נושא בעברית, פרויקט ו־plot, מוסר הודעה ומוודא שהמצב עבר מ־`queued` ל־`acked`. הוא לא שולח לסשנים קיימים.

**כדי שסוכן יקבל הודעות בזמן אמת**, בקשו ממנו במפורש להשתמש בסקיל [love-bridge](skill/love-bridge/SKILL.md) ולהאזין בשם ובפרויקט המתאימים. לדוגמה, ״פתח ערוץ Love Bridge בשם נועה, לפרויקט Orchid, לתפקיד בדיקות שחרור, עם ה־plots של mobile ושל release. האזן להודעה אחת וסגור את הערוץ״. ב־Codex אפשר לבחור `$love-bridge` וב־Claude Code להשתמש ב־`/love-bridge`. לקוח פתוח עשוי להזדקק לסשן חדש כדי לגלות את הסקיל.

### הפעלה ידנית בשני מסופים

במסוף הראשון מפעילים מאזין. בשימוש עם סוכן אמיתי מחליפים את מזהה הדוגמה במזהה של הסשן עצמו.

```sh
love-bridge listen --id agent:orchid-qa --name "נועה" --harness custom \
  --project Orchid --purpose "בדיקות שחרור" --topic "גרסת מובייל" \
  --plot mobile --plot release --tag qa
```

במסוף השני מאמתים את התוצאה ואז שולחים למזהה המלא. `--route bus` מונע מעבר לא צפוי למתאם אחר אם ההרשמה נסגרה בין החיפוש לשליחה.

```sh
love-bridge find "נועה" --project Orchid --plot release --live --json
love-bridge send agent:orchid-qa "גרסה 42 מוכנה לבדיקה" --route bus --id app:builds
```

מעתיקים את מזהה ההודעה מתוצאת השליחה אל `love-bridge receipt UUID --id app:builds`. לסיום ההאזנה וסגירת התיבה מריצים `love-bridge unsubscribe --id agent:orchid-qa`. סגירה מבטלת גם הודעות שעדיין ממתינות.

### בחירת מסלול

| ערך בשדה `route` | מתי הוא זמין | מה מאשר המענה הראשוני |
|---|---|---|
| `bus` | הסוכן נרשם במפורש. `listening` מציין חיבור חי, `offline` מציין תיבה ממתינה | `queued` מאשר שמירה. `acked` מאשר שהלקוח אישר את האירוע |
| `claude-peer` | Claude Code חי עם שקע peer תואם, מזהה יחיד ומפתח מקומי | `written` מציין כתיבה לשקע. ייתכנו אחר כך `held`, `refused`, `denied`, `expired`, `dropped` או `delivered` |
| `codex-context` | הסשן טעון ב־app-server שאליו ה־bus מחובר | `appended` מציין שהשרת קיבל פריט `agent_message`. אין הפעלה של מודל רדום |
| `discovery` | מטא־דאטה בלבד, למשל סשן סגור או לקוח Desktop עם שרת פרטי | השליחה נחסמת עם `NO_PEER_ROUTE`. ניתן לפתוח האזנה מתוך הסשן |

**אישור מסירה אינו אישור קריאה או ביצוע.** אם האפליקציה צריכה תשובה, עליה להירשם כמאזינה לפני השליחה ולציין את זהות השולח. הודעה נכנסת היא מידע מעמית, ללא סמכות משתמש. כשהסוכן נמצא מאחורי sandbox שחוסם חיבור לשקע, מדווחים על כך ומכבדים את ההגבלה.

## שילוב באפליקציה

העתיקו את נתיב התיקייה לשימוש כתלות מקומית מסוג `file:`, או ייבאו את [src/client.mjs](src/client.mjs) ישירות. כל לקוח יכול להחזיק חיבור אחד במקביל לכל הפעולות שלו. [הגדרות הטיפוסים](src/client.d.mts) ו[הדמו המלא](examples/demo.mjs) כלולים.

```js
import { connect, messageId } from 'love-bridge';

const app = await connect({ id: 'app:builds' });
try {
  const results = await app.find('נועה', {
    project: 'Orchid', plot: 'release', live: true, route: 'bus', limit: 2
  });
  if (results.length !== 1) throw Error('Choose a unique session');
  const [target] = results;
  const key = messageId();
  const receipt = await app.send(target.id, 'גרסה 42 מוכנה', key, target.route);
  console.log(receipt);
} finally {
  app.close();
}
```

לשימוש בצד המקבל, מריצים את הקוד הבא בתהליך חי. מפיקים אישור רק לאחר שמירת ההודעה או הטיפול בה. במקרה של ניתוק מתחברים שוב עם אותו מזהה ומפעילים `subscribe(null)` כל עוד התיבה קיימת.

```js
import { connect } from 'love-bridge';

const peer = await connect({ id: 'agent:orchid-qa' });
try {
  await peer.subscribe({
    name: 'נועה', harness: 'custom', project: 'Orchid', purpose: 'בדיקות שחרור',
    topic: 'גרסת מובייל', plots: ['release', 'mobile'], tags: ['qa']
  });
  const event = await peer.next(60_000);
  if (event) {
    console.log(JSON.stringify(event));
    await peer.ack(event.id);
  }
} finally {
  peer.close();
}
```

ב־Python אפשר להעתיק את [peer.py](examples/peer.py) ללא תלויות. מתוך תיקיית `examples` אפשר להריץ `python3 -B peer.py` לחיפוש בלבד. דוגמת [בדיקה דו־כיוונית](test/python.test.mjs) מחברת את Python ללקוח JavaScript ומאמתת גם את התשובה. לשפות נוספות ראו את [מפרט השקע והמתאמים](PROTOCOL.md).

## חיבור Agent Wayz ודפדפן

המאזין נרשם עם `--map "$MAP"`. בעל המפה בודק את האירוע עם `love-bridge wayz "$MAP" --dry-run`. לאחר בחירת יעד מפורש אפשר להריץ `love-bridge wayz "$MAP" --to "$TARGET" --watch`. אירועי תכנון, עבודה ואימות מגיעים למאזין של המפה בלבד. אין צורך בהודעת משתמש או ב־hook. [המתאם](WAYZ.md) לא משנה את הגדרות Agent Wayz. קבלת האירוע משחררת המתנה פעילה. היא לא מפעילה מודל רדום.

לקבלת הודעה בודדת מדפדפן הריצו `love-bridge pair --to "$TARGET"` ופתחו את הכתובת הפרטית רק במחשב המקבל. שתפו את ההזמנה שבתוך הדף עם השולח, השוו את הקודים בערוץ מוכר ואשרו את תוכן ההודעה במחשב המקבל. [הוראות הצימוד](PAIRING.md) כוללות מגבלות רשת וביטול.

## איתור סשנים

- `love-bridge find "mobile גרסה"` מחפש את כל המילים, כולל חלקי מילים, בלי תלות ברישיות או בניקוד. שדות החיפוש כוללים מזהה, שם, harness, תפקיד, פרויקט, נושא, מצב, תגיות ו־plots.
- `--live` מציג יעדי מסירה פעילים. `--route bus --live` מציג רק סוכנים שהתחברו להאזנה. התאמה מלאה למזהה או שם מקבלת עדיפות. משתמשים ב־`--limit` ו־`--offset` לדפדוף.
- `--project`, `--plot`, `--harness` ו־`--route` הם מסננים מדויקים. אם נתיב הפרויקט חלקי, עדיף להזין אותו כמילות חיפוש.
- המקורות הם מטא־דאטה מקומי של Codex, רישומי Claude Code, שמות קבצים ותיקיות של סשני Claude והרשמות מפורשות. סשן Claude היסטורי מציג את שם תיקיית הפרויקט המקודד. המערכת אינה קוראת תמלילי שיחות כדי להסיק את המשימה. פרופילים מפורשים נותנים את התיאור העשיר ביותר.
- עדכון מנוי פעיל מתבצע בקריאה נוספת ל־`subscribe` עם הפרופיל המלא. ההרשמה גוברת על מסלול מקורי באותו מזהה עד ביטול או פקיעה. שינויי הרשמה מיידיים. רענון מתאמים מתבצע בדרך כלל כל שתי שניות. מטא־דאטה של Codex נבדק לפי שינוי בקבצים והיסטוריית Claude מתרעננת מדי דקה.

## אמינות ופרטיות

מומלץ לשמור את ה־UUID אצל השולח לפני השליחה. בניסיון חוזר משתמשים **באותו מזהה, יעד, גוף ושולח**. אם החיבור אבד אחרי כתיבה למתאם מקורי, בודקים את הקבלה. `unknown` משמעו שהמסירה אינה ודאית. המערכת לא שולחת שוב באופן אוטומטי. שגיאת `ROUTE_CHANGED` דורשת חיפוש מחדש.

תיבת מנוי שומרת עד 1,000 הודעות, עד 16 KiB כל אחת. הודעה ממתינה פוקעת אחרי 24 שעות. התיבה נשארת זמינה עד 24 שעות לאחר ניתוק רגיל. במצב קריסה תופעל תקופת השמירה שנכתבה לאחרונה. הודעה שלא אושרה תימסר שוב אחרי חיבור מחדש. על הלקוח למנוע עיבוד כפול לפי `event.id`. ה־CLI מאשר לאחר כתיבה מוצלחת ל־stdout. `--once` מחזיר אירוע יחיד, ו־`love-bridge wait --id ID --timeout 60` ממשיך האזנה בפרופיל השמור. הזמן ב־CLI בשניות וב־SDK במילישניות.

ברירת המחדל היא **אמון בתהליכים של אותו חשבון מערכת הפעלה**. הם יכולים לבחור מזהה, לחפש מטא־דאטה ולשלוח. `love-bridge policy` מציג את מיקום קובץ המדיניות ובודק אותו. [הוראות ההרשאות](PROTOCOL.md#policy) מסבירות איך להפעיל רשימת גישה לפי זהות, פעולה ויעד. `love-bridge audit --limit 30` מציג החלטות ומעברי מצב ללא גוף הודעות, מפתחות או מילות חיפוש. מזהים ומועדים כן מופיעים בו.

הנתונים פרטיים לחשבון המקומי. הודעות ממתינות נשמרות ב־SQLite ללא הצפנה ייעודית. הנתב אינו פותח פורט לרשת. צימוד דפדפן מופעל בנפרד. אין בידוד מפני תוכנה זדונית באותו חשבון או אישור לשימוש ארגוני. שליחה ל־harness יכולה להכניס תוכן להקשר שהוא ישלח בהמשך לספק המודל שלו.

## התקנה, בדיקה והסרה

נבדק על macOS עם Node 26.5, Claude Code 2.1.357, Codex CLI 0.178 והבינארי שב־ChatGPT Desktop בגרסה 0.180.0-alpha.5.1. המתאם של Claude משתמש גם ב־`/usr/bin/perl` לבדיקת זהות התהליך דרך מערכת ההפעלה. פרוטוקולי ה־harnesses עשויים להשתנות.

```sh
bun install --frozen-lockfile --ignore-scripts
node setup.mjs
love-bridge start
love-bridge demo
love-bridge bench
node --test
LOVE_BRIDGE_TEST_CODEX=1 LOVE_BRIDGE_TEST_CLAUDE=1 node --test
```

ההתקנה יוצרת קישורים ב־`~/.local/bin`, ב־`~/.codex/skills` וב־`~/.claude/skills`. השאירו את התיקייה במקומה. כלי הבדיקה דורשים גם Python 3. הבדיקות המקוריות משתמשות בתיקיות פרטיות ובסשנים מבודדים, ללא בקשה למודל. אין הפעלה אוטומטית בכניסה למחשב. אחרי reboot מריצים `love-bridge start`.

להפעלה בחזית השתמשו ב־`love-bridge serve`. להפעלה בלי מקורות חיצוניים בסביבה נפרדת קבעו `LOVE_BRIDGE_HOME` לתיקייה פרטית והריצו `love-bridge start --no-native`. לסיום השתמשו ב־`love-bridge stop`. להרחקת הקישורים בלבד הריצו `node setup.mjs --remove`. מסד הנתונים נשאר בתיקיית המצב.
