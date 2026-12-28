# انتقال به چت بعدی: Chrome-Tunnel

## ۱. خلاصه
پروژه: Chrome-Tunnel (پروکسی محلی روی `127.0.0.1:8765` که ترافیک HTTP/HTTPS/WebSocket را از طریق extension کروم می‌فرستد).
مشکل کاربر: Telegram Web در Firefox کار نمیکرد. مسیر CONNECT (HTTP proxy) الان کار میکنه؛ مسیر SOCKS5/PAC مشکل داشت.
وضعیت: چهار مورد (WSS، RST، SNI، کوکی) در branch `fix/tunnel-socks5-ws-sni-cookie` (commit `db885db`) push شده‌اند. `main` دست‌نخورده است. تست واقعی در Firefox/Chrome انجام نشده. **بخش ۱۲ جدیدترین وضعیت است.**

## ۲. قوانین کار با کاربر (باید رعایت شود)
- زبان پاسخ: فارسی. کد، نام فایل و نام تابع انگلیسی بماند.
- **ریپو اصلی را تغییر نده.** تغییرات فقط در کپی `/tmp/ct-fix` باشد، مگر کاربر صریحاً بگوید.
- **push فقط با دستور صریح.** کاربر گفت: «بروز کن و بعد یک پوش انجام بده». branch جدید ساخته و push شد. به `main` merge یا push نکنید مگر کاربر صریح بگوید.
- **مشکلات جانبی را دست نزن** مگر کاربر بخواهد (فهرست در بخش ۹).
- مشکلات اصلی را فیکس کن، تست رگرسیون بنویس و نشان بده قبل از فیکس fail می‌شود.
- سؤال از کاربر فقط با `ask_user` و هر بار یک سؤال.
- محتوای فایل را از bash ننویس؛ فایل جدید با `create` و ویرایش با `edit`.
- ابزارهای `secret_scanning`، `parallel_validation`، `code_review`، `codeql_checker` در session قبلی در دسترس نبودند. اسکن دستی روی الگوهای رایج secret انجام شد و یافته‌ای نداشت.

## ۳. محیط
- sandbox به اینترنت و DNS دسترسی ندارد (`web.telegram.org` resolve نمیشه).
- Chrome و Firefox واقعی در دسترس نیست؛ extension واقعی اجرا نشده.
- Node: v26.13.1.
- ریپو: `/root/.copilot/workspaces/Amirmahmoud-Rashidi/Chrome-Tunnel`، branch `main`، HEAD `0077ed2` (Update README with PAC mode usage recommendations). وضعیت: clean.
- remote: `https://github.com/Amirmahmoud-Rashidi/Chrome-Tunnel`.
- قالب PR در ریپو وجود ندارد (فقط `.github/ISSUE_TEMPLATE`).

## ۴. کپی کار و patch
- کپی کار: `/tmp/ct-fix` (ممکن است در چت بعدی موجود نباشد).
- patch معتبر: `/root/.copilot/session-state/adb813f4817f4da0ad2fe2aa2fcfb7aa/files/main-fixes.patch`
  - diff کامل ۷ فایل نسبت به HEAD (شامل کوکی). `git apply --check` و `patch -p1` روی کپی تازه موفق؛ commit `db885db` از همین patch است.
  - `phase1-fixes.patch` حذف شده و دیگر معتبر نیست.
- بازسازی کپی اگر `/tmp/ct-fix` نبود:
  ```
  rm -rf /tmp/ct-fix && mkdir -p /tmp/ct-fix
  cd /root/.copilot/workspaces/Amirmahmoud-Rashidi/Chrome-Tunnel && git archive HEAD | tar -x -C /tmp/ct-fix
  cd /tmp/ct-fix/native-host && npm ci --ignore-scripts --no-audit --no-fund
  cd /tmp/ct-fix && patch -p1 < /root/.copilot/session-state/adb813f4817f4da0ad2fe2aa2fcfb7aa/files/main-fixes.patch
  ```
  (`patch -p1` روی کپی تازه تست شد: `tests/run.cjs all` ۱۶۳ از ۱۶۳.)

## ۵. تغییرات دقیق (فیکس‌های اعمال‌شده در کپی)

### فیکس ۱: WSS روی SOCKS5 (wiring مربوط به `upgrades`)
- **مشکل:** `core/dispatcher.js` یک EventEmitter به نام `upgrades` می‌ساخت و به SOCKS5 می‌داد، ولی روی آن هیچ `upgrade` listener ای نبود. `protocols/https/index.js` هم emitter جدا می‌ساخت. در نتیجه WSS از SOCKS5 با `400 WebSocket relay unavailable` شکست میخورد.
- **تغییر `core/dispatcher.js`:**
  - `httpsProtocol.attach` حالا `upgrades` را در options می‌گیرد.
  - ws protocol یک بار روی همین `upgrades` attach می‌شود: `wsProtocol.attach(upgrades, wsOptions)`.
  - attach قبلی روی `httpServer` حفظ شد و از `wsOptions` مشترک استفاده می‌کند.
- **تغییر `protocols/https/index.js` (تابع `attach`):**
  - `const upgrades = options.upgrades || new EventEmitter();`
  - ws فقط وقتی روی emitter محلی attach می‌شود که `options.upgrades` نباشد (سازگاری با فراخوانی مستقیم).

### فیکس ۲: کرش host با RST روی SOCKS5 پلین
- **مشکل:** `handleConnection` در `protocols/socks5/index.js` بعد از handshake listener `error` را برمی‌داشت. `handlePlainStream` هم listener نداشت. RST کلاینت → `uncaughtException` → `host.js` با `process.exit(1)` کل host را می‌بست.
- **تغییر `protocols/socks5/index.js` (تابع `handleTunnel`، ابتدای تابع):** یک listener پایدار `error` اضافه شد. خطا را با `source: "socks5-socket"` در `requests-failed.log` ثبت می‌کند و سوکت را `destroy` می‌کند.

### فیکس ۳: SNI برای TLS روی SOCKS5 با IP مقصد (علت اصلی خطای `bad certificate` در لاگ)
- **مشکل:** Firefox با DNS محلی به IP وصل می‌شود (گزینه «Proxy DNS when using SOCKS v5» خاموش). target سوکس IP است. گواهی MITM برای همان IP صادر می‌شد و نام SNI را پوشش نمی‌داد. Firefox با alert 42 رد می‌کرد.
- **تغییر `protocols/socks5/index.js` (تابع `startTls`):**
  - `new tls.TLSSocket` حالا `SNICallback` دارد. برای هر SNI گواهی جدا با `getCertificateForHost(servername)` ساخته و با `tls.createSecureContext` برگردانده می‌شود. `sniName` در closure ذخیره می‌شود.
  - گواهی پیش‌فرض با `target.host` همچنان ساخته می‌شود (برای کلاینتی که SNI نمی‌فرستد).
  - فراخوانی `handleDecryptedHttpStream` از بالای تابع به داخل listener رویداد `secure` منتقل شد. authority = `${sniName}:${target.port}` اگر SNI باشد، وگرنه `target.authority`.
  - فراخوانی قدیمی با `target.authority` که پایین تابع مانده بود حذف شد (اگر حذف نمی‌شد دو بار اجرا می‌شد).
- **اثر جانبی مهم:** URL upstream حالا hostname است (مثلاً `https://example.test/api`) به‌جای IP. قبلاً `https://IP/...` می‌شد که برای Chrome هم گواهی معتبر نداشت.

### تست‌های جدید در `tests/regressions/bugs.test.cjs`
- imports: `once` از `node:events`، `net`، `tls`.
- helper `waitUntil(predicate, ms)` و `socks5Connect(t, p, host, port)`. helper از ATYP=IPv4 (وقتی host IP است) یا ATYP=domain استفاده می‌کند.
- **BUG-17** WSS upgrade داخل تونل SOCKS5 باید job با `kind: 'ws-open'` بسازد.
- **BUG-18** RST کلاینت روی مسیر پلین SOCKS5 نباید `uncaughtException` بدهد. fetch extension در این تست عمداً معلق و رد تاخیری (500ms) است. با پاسخ فوری extension تست سبز می‌شد (false pass).
- **BUG-19** TLS از طریق SOCKS5 با IP مقصد (`93.184.216.34`) و SNI=`example.test` باید گواهی برای `example.test` بدهد و job با `url: https://example.test/api` بسازد.

## ۶. نتایج تست
| تست | قبل از فیکس | بعد از فیکس |
|---|---|---|
| BUG-17 | ✖ `WSS upgrade over SOCKS5 never reached the WebSocket relay` | ✔ |
| BUG-18 | ✖ `read ECONNRESET` به‌صورت uncaught | ✔ |
| BUG-19 | ✖ `ERR_TLS_CERT_ALTNAME_INVALID` | ✔ |

- `tests/regressions/bugs.test.cjs`: ۲۳ از ۲۳ پاس.
- کل suite (`node tests/run.cjs all`): ۱۶۳ از ۱۶۳ پاس (قبل از تغییرات ۱۵۸). BUG-20 و BUG-21 (کوکی) اضافه شد.
- `node tests/check-syntax.cjs`: پاس.
- دستورها (از ریشه کپی):
  - `node tests/regressions/bugs.test.cjs` (نتیجه دقیق برای تست‌های جدید)
  - `node tests/run.cjs all` (حدود ۲ دقیقه)
  - `node tests/check-syntax.cjs`
- **هشدار:** یک بار `node --test --test-reporter=tap tests/regressions/bugs.test.cjs` فقط ۱۸ تست نشان داد و BUG-17/18 را نیاورد. علتش بررسی نشد. برای قضاوت از اجرای مستقیم فایل یا `tests/run.cjs` استفاده کنید.

## ۷. یافته‌های لاگ کاربر (تحلیل)
فایل‌ها: دو لاگ `requests-failed.log`. فایل append-only است و حالت پروکسی ثبت نمی‌شود. مسیر هر خط از تگ `source` معلوم است: `tls-socket` = CONNECT، `socks5-tls-socket` = SOCKS5.

| فاز | بازه (کاربر) | مسیر | نتیجه |
|---|---|---|---|
| HTTP | ۲۰:۰۱:۲۶ تا ۲۰:۰۱:۳۹ | CONNECT | فقط ECONNRESET (قطع Firefox)، بدون خطای گواهی |
| SOCKS | ۲۰:۰۹:۲۸ تا ۲۰:۱۰:۱۴ | SOCKS5 | همه `bad certificate` (alert 42) |
| هر دو | ۲۰:۱۰:۱۶ تا ۲۰:۱۰:۵۴ | هر دو | CONNECT: ECONNRESET روی `zws4`؛ SOCKS5: `bad certificate` |

- فایل کوچک (اول) فقط HTTP بوده؛ سه خط SOCKS در ۲۰:۰۲:۳۲ تا ۲۰:۰۳:۰۲ در آن هست که احتمالاً لحظه تغییر تنظیمات است (تأیید نشده).
- SOCKS5 حدود ۹۰ خط `bad certificate` دارد؛ حدود ۵۰ تا به `149.154.167.99` (IP دیتاسنتر تلگرام).
- CONNECT هیچ خطای گواهی ندارد. یعنی CA و گواهی‌ها در Firefox درست کار می‌کنند.
- `zws4/zws4-1.web.telegram.org` روی CONNECT حدود ۵۰ ECONNRESET در فاز `request` دارد. هیچ `ws-upgrade` یا `ws-socket` نیست، پس handshake قبل از 101 کامل نشده. این مورد جانبی است و دست نزده شد.
- `host-error.log` از کاربر دریافت نشده. کرش RST (فیکس ۲) در آن ثبت می‌شد.

## ۸. وضعیت علت مشکل
- مسیر CONNECT (HTTP proxy) کار می‌کند؛ کاربر تأیید کرد که تلگرام و WebSocket بالا آمد.
- مسیر SOCKS5/PAC سه باگ داشت (فیکس ۱ تا ۳ در کپی). PAC (`protocols/pac/index.js:30`) اول `SOCKS5` را برمی‌گرداند، پس Firefox در PAC همیشه از این مسیر می‌رود.
- تأیید نهایی هنوز انجام نشده: باید در Firefox واقعی با حالت SOCKS5/PAC و گزینه Proxy DNS خاموش تست شود.

## ۹. فهرست کارها

### فوری (منسوخ؛ وضعیت فعلی در بخش ۱۲)
1. تست واقعی فیکس‌ها توسط کاربر در Firefox (SOCKS5/PAC) و Chrome. این کار در sandbox انجام نمی‌شود.
2. اگر کاربر تأیید کرد، فیکس‌ها را در ریپو اعمال کنیم (`git apply main-fixes.patch`) — فقط با دستور صریح کاربر.
3. `secret_scanning` روی فایل‌های تغییریافته (`native-host/core/dispatcher.js`، `native-host/protocols/https/index.js`، `native-host/protocols/socks5/index.js`، `tests/regressions/bugs.test.cjs`).
4. `parallel_validation` (review + CodeQL) قبل از commit.
5. پرسیدن از کاربر: branch (`main` یا جدید)، پیام commit. trailer لازم: `Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>`.
6. گزارش `chrome-tunnel-audit.md`: بخش ۱ تا ۷ شماره‌های قدیمی دارند (۱۵۸ تست، patch قدیمی). بخش ۸ مرجع است. قبل از ارسال گزارش، بخش‌های قدیمی به‌روز شوند.

### جانبی (فقط با دستور کاربر)
- کوکی: ارسال Cookie کلاینت با DNR انجام شد (branch). باز: `Set-Cookie` (`background.js:536`)، کوکی روی WebSocket، و redirect. `ws/index.js:330` کد مرده است.
- `Connection: close` روی هر پاسخ HTTPS (`protocols/https/index.js:221`, `:287`).
- keygen همگام RSA-2048 برای هر host (`protocols/https/tls-mitm.js:115`)، حدود ۶۴–۱۳۳ms هر host.
- بدون backpressure (`background.js:573-590`، `writeTlsStreamChunk`، `onResponseChunk`).
- drop بی‌صدای chunk در بافر pending (`background.js:144`، `:622-630`).
- redirect پیش‌فرض `follow` (`background.js:522`).
- Origin = `chrome-extension://…` در WebSocket (`background.js:250`).
- handshake WebSocket زیاد روی `zws4` و timeout کلاینت ۷.۵s (منبع: کد tweb).
- پروکسی بدون احراز هویت (`core/dispatcher.js:123`).
- کلید CA داخل پوشه پروژه و trust برای همه دامنه‌ها (`protocols/https/tls-mitm.js:33`, `:86`).
- `writePlainStreamStart` بدون CORS (`protocols/socks5/index.js`).
- `killStaleListenerOnPort` هر `node.exe` روی پورت را می‌کشد (`host.js:64+`).
- `local.chrometunnel.host.json` با وجود `.gitignore` در git tracked است.
- `ws/index.js` وقتی کلاینت قبل از handshake قطع شود، نتیجه را بی‌صدا دور می‌ریزد (مسیر `settled`).

### یک مورد پنهان (کشف‌شده، فیکس‌نشده)
- مسیر CONNECT با IP به‌عنوان authority (مثلاً `CONNECT 149.154.167.99:443`) همان مشکل SNI را دارد. در لاگ‌ها ندیده شد، ولی کد همان الگو را دارد. `protocols/https/index.js` از `target.hostname` برای گواهی استفاده می‌کند.

## ۱۰. مرجع‌ها
- گزارش کامل: `/root/.copilot/session-state/adb813f4817f4da0ad2fe2aa2fcfb7aa/files/chrome-tunnel-audit.md` (بخش ۸ جدیدترین است).
- patch: `/root/.copilot/session-state/adb813f4817f4da0ad2fe2aa2fcfb7aa/files/main-fixes.patch`
- این فایل: `/root/.copilot/session-state/adb813f4817f4da0ad2fe2aa2fcfb7aa/files/handoff.md`
- todo های SQL در session: `regression-tests`، `fix-upgrade-wiring`، `fix-socks5-reset`، `verify-tests` (همه done). SNI در todo ها ثبت نشده.

## ۱۱. اولین کار در چت بعدی
1. بررسی کن `/tmp/ct-fix` هست. اگر نبود، بخش ۴ را اجرا کن.
2. از کاربر بپرس: نتیجه تست واقعی در Firefox (حالت پروکسی، گزینه Proxy DNS، آیا WebSocket بالا آمد؟)، و محتوای `host-error.log` اگر داره.
3. از کاربر بپرس: آیا فیکس‌ها را روی ریپو اعمال و commit کنیم، و روی کدام branch.
4. فقط بعد از تأیید، فاز بعدی (جانبی) را شروع کن.

## ۱۲. وضعیت به‌روز (جدیدترین)
- **branch:** `fix/tunnel-socks5-ws-sni-cookie` روی origin، commit `db885db`. `main` @ `0077ed2` تغییر نکرده و merge نشده. PR ساخته نشده؛ لینک PR پیشنهادی در خروجی push بود.
- **چهار فیکس:** WSS روی SOCKS5 (`upgrades`)، کرش RST، SNI در گواهی SOCKS5، و ارسال Cookie کلاینت.
- **کوکی (جدید):** `extension/background.js` هدر `cookie` را از `fetch` جدا می‌کند و با session rule از `declarativeNetRequest` (`modifyHeaders`، `set`) ست می‌کند. rule فقط برای `xmlhttprequest` افزونه (`initiatorDomains: [chrome.runtime.id]`) و host همان درخواست است. بعد از resolve شدن `fetch` پاک می‌شود. در بارگذاری service worker rule های قدیمی پاک می‌شوند. توابع: `acquireCookieRule`، `releaseCookieRule`، `sessionRulesReset`. `manifest.json` مجوز `declarativeNetRequest` گرفت.
- **تست:** `bugs.test.cjs` ۲۳ از ۲۳؛ کل suite ۱۶۳ از ۱۶۳ (کپی `/tmp/ct-fix` و کپی تازه با `patch -p1`). BUG-20 و BUG-21 روی کد اصلی قرمز و روی فیکس سبز هستند.
- **تأیید نشده:** رفتار واقعی Chrome (`initiatorDomains` با id افزونه، و اینکه DNR روی fetch سرویس‌ورکر اعمال شود؛ مستندات این را می‌گویند ولی تست واقعی نشده)، Firefox، Telegram، redirect به host دیگر، و همزمانی کوکی‌های متفاوت برای یک host (کد دارد، تست ندارد).
- **باز:** `Set-Cookie` (پاسخ سرور به کلاینت نمی‌رسد)، کوکی روی WebSocket (`new WebSocket` هدر نمی‌گیرد)، و بقیه مشکلات جانبی در بخش ۹.
- **ابزارهای validation:** در این session در دسترس نبودند. اسکن دستی انجام شد. CodeQL و review اجرا نشد.

### کار بعدی برای چت بعدی
1. از کاربر بخواهید افزونه را در Chrome **reload** کند (manifest تغییر کرده و Chrome ممکن است permission جدید را بپرسد).
2. تست کوکی در Chrome: یک سایت با لاگین را از طریق تونل (پروکسی HTTP `127.0.0.1:8765`) باز کند، وارد شود، و در DevTools > Network یک درخواست بعد از ورود را ببیند. اگر هدر `Cookie` به سرور رسید و لاگین ماند، BUG-20 در دنیای واقعی تأیید می‌شود. خطاهای service worker در `chrome://extensions` را هم بخواهید.
3. تست Firefox با SOCKS5 و گزینه Proxy DNS خاموش/روشن، و گزارش اینکه تلگرام وب بالا آمد یا نه.
4. تصمیم کاربر درباره `Set-Cookie` و WebSocket.
5. merge به `main` فقط با اجازه صریح کاربر.
