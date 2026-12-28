# گزارش بررسی Chrome-Tunnel و مشکل Telegram Web در Firefox

وضعیت: **هیچ تغییری در ریپو داده نشده.** تست‌ها و آزمایش‌ها روی کپی موقت (`git archive HEAD`) انجام شد.
کامل بودن: `node tests/run.cjs all` روی کپی → ۱۵۸ از ۱۵۸ پاس.

محدودیت: sandbox به اینترنت و Chrome دسترسی نداره. پس مواردی که به رفتار واقعی extension یا سرور Telegram وابسته‌اند، «تأییدنشده» علامت خوردن.

---

## ۱. خلاصه

| # | مورد | وضعیت | اولویت |
|---|------|-------|--------|
| A | WebSocket (WSS) روی SOCKS5 همیشه با `400` شکست میخوره | **تأیید‌شده با آزمایش** | بالا برای PAC/SOCKS5؛ **طبق گفته شما احتمالاً HTTP proxy بوده، پس این مورد علت اصلی شما نیست** |
| B | RST کلاینت روی مسیر HTTP پلین SOCKS5 باعث `uncaughtException` و خروج کل native host میشه | **تأیید‌شده با آزمایش** | بالا برای SOCKS5؛ برای حالت HTTP proxy اجرا نمیشه |
| C | کوکی‌ها پشتیبانی نمیشن (Cookie ارسال نمیشه، Set-Cookie برنمیگرده) | از روی کد؛ تأیید در Chrome لازم | متوسط تا بالا برای سایت‌های مبتنی بر کوکی |
| D | trust گواهی CA در Firefox | محتمل ولی کمتر از A/B | متوسط |
| E | کش/Service Worker مرورگر پس از خطای قبلی | فرضیه؛ با پنجره private تست میشه | متوسط |
| F | سایر باگ‌ها و ریسک‌های کارایی/امنیت (بخش ۳) | از روی کد | متوسط تا پایین |

---

## ۲. مشکل Telegram در Firefox

### ۲-۰. وضعیت با توجه به حالت HTTP proxy (گفته شما)
- مسیر HTTP proxy: `CONNECT` → TLS MITM → upgrade → relay WebSocket → `ws-open` به extension. باگ A و B در این مسیر اجرا نمیشن.
- پس علت احتمالی بعدی روی این مسیر:
  1. **اتصال WebSocket در extension** به `apiws` تلگرام شکست میخوره (Origin = `chrome-extension://…` یا timeout). لاگ: `source=ws-upgrade` با `reason` شامل `WebSocket failed to connect` یا `Gateway Timeout`.
  2. **trust گواهی** (بخش D). لاگ: `source=https-request` یا `tls-socket` با `unknown ca`.
  3. **کوکی‌ها** (بخش C) برای صفحه/API غیر WebSocket.
  4. **کش یا Service Worker** Firefox (بخش E).
- تشخیص قطعی با همین سه فایل: `requests-failed.log` و Console/Network در Firefox.
- توجه: اگر Firefox هم HTTP proxy و هم SOCKS5 را ست داشته باشد، ممکنه بین آنها تفاوت دقیق رفتار داشته باشه. برای اطمینان، SOCKS را خالی کنید و دوباره تست کنید.

### A. WSS از SOCKS5 شکست میخوره (تأیید‌شده)
- `native-host/core/dispatcher.js:47` یک EventEmitter به اسم `upgrades` می‌سازه و در خط `:82` به handler سوکس پاس میده.
- `native-host/protocols/https/index.js:22-23` یک emitter **دیگه‌ای** می‌سازه و ws روی اون attach میشه. هیچ‌کس روی emitter دیسپچر لیسن نمیکنه.
- `native-host/protocols/socks5/index.js:286` چک میکنه `listenerCount("upgrade")` صفره و `WebSocket relay unavailable` پرتاب میکنه. همین خطا در `https/index.js:149` هم هست و بعد با `400` جواب داده میشه.
- **آزمایش** (`CONNECT example.com:443` در مقابل SOCKS5، سپس upgrade به `/apiws`):
  - CONNECT: یک job با `kind: "ws-open"` برای extension ساخته شد.
  - SOCKS5: فوراً `HTTP/1.1 400 Bad Request`، صفر job.
- **چرا مهمه:** `protocols/pac/index.js:30` اول `SOCKS5` رو برمی‌گردونه. Firefox در حالت PAC یا SOCKS5 دستی همه ترافیک رو از اینجا می‌فرسته. Telegram Web (کد عمومی tweb: `new WebSocket(this.url, 'binary')` با timeout اتصال `7500ms`) ترافیک MTProto رو روی WebSocket میزنه. پس WebSocket همیشه شکست میخوره و کلاینت مدام reconnect میکنه.
- **نشانه در لاگ کاربر:** `native-host/requests-failed.log` باید خط `reason="WebSocket relay unavailable"` داشته باشه.
- در حالت **HTTP proxy (CONNECT)** این باگ وجود نداره.

### B. کرش با RST روی SOCKS5 پلین (تأیید‌شده)
- `socks5/index.js` در `handleConnection` (خط ~۳۰–۳۷ و `cleanup()` در خط `:100`) listener `error` رو قبل از tunnel برمیداره.
- `handlePlainStream` (خط `:234`) هیچ `error` listener نداره.
- **آزمایش:** کلاینت بعد از درخواست HTTP با RST قطع میکنه → `UNCAUGHT ECONNRESET`.
- `native-host/host.js:47-50` در این حالت `process.exit(1)` میزنه. نتیجه: همه درخواست‌های در حال اجرا (از جمله WebSocket تلگرام) قطع میشن و extension بعد از ~۲ ثانیه دوباره وصل میشه.
- کنترل‌ها (HTTP CONNECT و HTTP پلین) کرش نکردن. مسیر TLS هم با rejection و RST کرش نکرد.

### C. کوکی‌ها (از روی کد، تأیید در Chrome لازم)
- `extension/background.js:522-524`: `fetch` بدون `credentials` اجرا میشه. طبق مستندات/پاسخ‌های Chrome، کوکی cross-origin بدون `credentials: 'include'` ارسال نمیشه.
- هدر `Cookie` که Firefox می‌فرسته به `fetch` داده میشه؛ طبق Fetch spec این هدر forbidden است و احتمالاً بی‌صدا حذف میشه.
- `background.js:536`: `Set-Cookie` در پاسخ `fetch` قابل خواندن نیست، پس کوکی‌های سرور هرگز به Firefox نمیرسن.
- `ws/index.js:330` فیلتر `set-cookie` داره ولی WebSocket API هدرهای پاسخ رو نمیده، پس این کد عملاً مرده است.
- اگه Telegram برای نشست به کوکی تکیه کنه، Firefox با نشست نامعتبر روبه‌رو میشه. این فرضیه باید با DevTools تأیید بشه.

### D. trust گواهی CA در Firefox (محتمل، کمتر از A/B)
- Firefox روی ویندوز به‌صورت پیش‌فرض CAهای نصب‌شده در store سیستم رو قبول میکنه (`security.enterprise_roots.enabled`).
- پس اگه Chrome با CA کار میکنه، Firefox هم معمولاً کار میکنه، مگر:
  - گزینه «Allow Firefox to automatically trust third-party root certificates» غیرفعال باشه،
  - Firefox بعد از import CA ریستارت نشده باشه،
  - CA دوباره ساخته شده باشه و نسخه قدیمی trust شده باشه.
- README (خط ~۱۰۷) فقط Windows store رو میگه و Firefox رو ذکر نکرده.
- نشانه در لاگ: `source=tls-socket` یا `socks5-tls-socket` با `reason` شامل `alert unknown ca` / `bad certificate`.

### E. کش و Service Worker مرورگر
- Firefox پاسخ‌های تونل رو کش میکنه و Telegram از Service Worker استفاده میکنه. اگه یک نسخه خراب یا SW ثبت‌شده‌ای باقی مونده باشه، ممکنه بعد از رفع مشکل هم ادامه پیدا کنه.
- تست: پنجره private (بدون کش/کوکی/SW). اگه کار کرد، کش یا SW مقصره.
- هشدار: پاک‌کردن site data وب تلگرام در Firefox باعث logout میشه. اول فقط cache رو پاک کنید.

---

## ۳. سایر یافته‌های کد

| شدت | مورد | مکان |
|-----|------|------|
| متوسط | **بدون backpressure**: `res.write` و `tlsSocket.write` خروجی `write()` رو چک نمیکنن، و extension بدون flow control داده رو از `reader.read()` میفرسته؛ برای دانلود بزرگ حافظه زیاد مصرف میشه | `background.js:573-590`, `protocols/https/index.js` (`writeTlsStreamChunk`), `protocols/http/index.js` (`onResponseChunk`) |
| متوسط | **هر پاسخ HTTPS با `Connection: close`** میشه، پس برای هر درخواست TLS handshake جدید لازمه. برای Telegram Web که درخواست زیاد داره، کند کننده است | `protocols/https/index.js:221`, `:287` |
| متوسط | **keygen همگام RSA-2048** برای هر host جدید. در این ماشین ۶۴ تا ۱۳۳ms برای هر host (جمعاً ~۴۲۶ms برای ۵ host) و event loop رو میبنده | `protocols/https/tls-mitm.js:115` |
| متوسط | **drop بی‌صدای chunk**: بافر pending بعد از قطع پورت به ۲۰۰ پیام محدوده و قدیمی‌ترین پیام (ممکنه chunk بدنه باشه) حذف میشه. پاسخ ناقص بدون خطا | `background.js:144`, `:622-630`, `:639`, `:649` |
| متوسط | **fetch redirect را دنبال میکنه** (پیش‌فرض `follow`). پس 3xx، `Location` و `Set-Cookie` مرحله redirect به Firefox نمیرسن و جریان‌های لاگین ممکنه خراب بشن | `background.js:522` |
| متوسط | **WebSocket از extension با Origin = `chrome-extension://…`** ساخته میشه و قابل تغییر نیست. اگه Telegram روی Origin سخت‌گیری کنه، شکست میخوره (تأییدنشده) | `background.js:250` |
| متوسط | **timeout کلاینت Telegram برای اتصال WebSocket ۷.۵ ثانیه** است، ولی تونل چند hop اضافه داره (Firefox → host → extension → Chrome). شروع سرد ممکنه از این timeout بگذره | tweb `websocket.ts` (منبع خارجی) |
| امنیت، متوسط | **پروکسی localhost بدون احراز هویت**: هر پروسس محلی می‌تونه با `<all_urls>` از شبکه Chrome استفاده کنه | `core/dispatcher.js:123` |
| امنیت، متوسط | **کلید خصوصی CA داخل پوشه پروژه** (`native-host/ca/ca-key.pem`). مجوز `0600` روی ویندوز اثری نداره. CA برای **همه دامنه‌ها** trust میشه و بدون name constraints است | `protocols/https/tls-mitm.js:33`, `:86` |
| پایین | `writePlainStreamStart` هدرهای CORS رو اعمال نمیکنه، برخلاف مسیرهای HTTP و HTTPS | `protocols/socks5/index.js` (تابع `writePlainStreamStart`) |
| پایین | `killStaleListenerOnPort` هر `node.exe` روی پورت ۸۰۶۵ رو میکشه. `stdin` بسته‌شدن فقط لاگ میکنه و host زنده میمونه تا اجرای بعدی | `host.js:64+`, `native-messaging.js:109` |
| پایین | `local.chrometunnel.host.json` با وجود `.gitignore` در git tracked است؛ `install.ps1` اون رو تغییر میده و git dirty میشه | `git ls-files`, `.gitignore` |

---

## ۴. روش تشخیص (بدون تغییر کد)

1. **`native-host/requests-failed.log`** را باز کنید و جستجو کنید:
   - `WebSocket relay unavailable` → باگ A تأیید میشه.
   - `tls-socket` با `unknown ca` یا `bad certificate` → مشکل trust (D).
2. **`native-host/host-error.log`**: `ECONNRESET` یا `uncaughtException` → باگ B.
3. **Firefox → تنظیمات Proxy**: کدام حالت است؟ PAC یا SOCKS5 → باگ A فعاله. HTTP proxy → باگ A فعال نیست.
4. **کنترل با curl** (از ریشه ریپو، CA را قبلاً trust کرده باشید):
   ```
   curl -x http://127.0.0.1:8765 --cacert native-host\ca\ca-cert.pem -I https://web.telegram.org/k/
   ```
   اگه OK است، پایپ‌لاین سالمه و مشکل در Firefox، کوکی یا کش است.
5. **Firefox private window + DevTools**: Network (کد وضعیت و هدرها) و Console (متن خطای WebSocket) را کپی کنید.

---

## ۵. پلن پیشنهادی (منتظر تأیید شما)

**فاز ۱: باگ‌های قطعی (کوچک، با تست)**
- A: یک emitter مشترک برای `upgrades` بسازیم که ws protocol روی آن attach باشه و هم SOCKS5 و هم HTTPS ازش استفاده کنن (`dispatcher.js`, `https/index.js`, `socks5/index.js`).
  - تست رگرسیون `BUG-17`: WSS روی SOCKS5 باید job `ws-open` بسازه (الگوی آزمایش بالا).
- B: listener خطای سوکت رو تا پایان tunnel نگه داریم (یا در `handlePlainStream` اضافه کنیم).
  - تست رگرسیون `BUG-18`: RST روی مسیر پلین SOCKS5 نباید `uncaughtException` بده.

**فاز ۲: کوکی‌ها (بعد از تأیید در Chrome)**
- گزینه‌ها: `declarativeNetRequest` برای هدر Cookie، `webRequest.onHeadersReceived` برای Set-Cookie، یا همگام‌سازی با `chrome.cookies`. این تصمیم معماری است و باید با شما باشد.

**فاز ۳: کارایی و پایداری**
- Keep-alive واقعی برای HTTPS به‌جای `Connection: close`.
- یک کلید برای همه leaf certها یا تولید async با cache.
- Backpressure و جایگزین کردن drop بی‌صدا با fail کردن کل درخواست.
- سیاست redirect (`manual` + relay) با توجه به محدودیت `opaqueredirect`.

**فاز ۴: امنیت**
- توکن احراز برای پروکسی محلی.
- انتقال کلید CA به پوشه کاربر (خارج از پروژه).
- بررسی name constraints روی CA.
- حذف `killStaleListenerOnPort` یا محدود کردن آن به فرایندهای خودِ ماژول.

---

## ۶. اجرای آزمایش‌ها (بازتولید)

آزمایش‌ها در `/tmp/ct-audit` اجرا شدند و بعد پاک شدند. برای بازتولید:
- کپی تمیز: `git archive HEAD | tar -x -C <dir>` و سپس `npm ci --prefix native-host --ignore-scripts`.
- سرور: `createDispatcher({port, sendToExtension: job => ...})` از `native-host/core/dispatcher.js`.
- کلاینت SOCKS5: greeting `05 01 00` → CONNECT با ATYP=3 → درخواست HTTP یا TLS → `resetAndDestroy()`.

---

## ۷. نتیجه اجرای فاز ۱ (تاریخی؛ وضعیت فعلی در بخش ۹)

**تغییرات** (patch: `files/phase1-fixes.patch`، `git apply --check` روی ریپو موفق):
- `core/dispatcher.js`: یک emitter مشترک `upgrades` می‌سازه و ws را یک‌بار روی آن attach میکنه. همان emitter به https پاس داده میشه.
- `protocols/https/index.js`: اگر `options.upgrades` بیاد از همان استفاده میکنه و دوباره ws attach نمیکنه. فراخوانی مستقیم بدون `upgrades` مثل قبل کار میکنه.
- `protocols/socks5/index.js`: در `handleTunnel` یک error listener پایدار اضافه شده، تا RST کلاینت کرش نکنه و در `requests-failed.log` ثبت بشه.
- `tests/regressions/bugs.test.cjs`: BUG-17 (WSS روی SOCKS5) و BUG-18 (RST روی SOCKS5 پلین).

**نتایج تست**

| مرحله | نتیجه |
|---|---|
| BUG-17 روی کد فعلی | ✖ `WSS upgrade over SOCKS5 never reached the WebSocket relay` |
| BUG-18 روی کد فعلی | ✖ `read ECONNRESET` به‌صورت uncaught |
| `bugs.test.cjs` بعد از fix | ۲۰ از ۲۰ پاس |
| کل suite (`node tests/run.cjs all`) | ۱۶۰ از ۱۶۰ پاس (قبلی ۱۵۸) |
| `tests/check-syntax.cjs` | پاس |

**پوشش‌نداده (نیاز به تست واقعی):** کوکی‌ها، trust گواهی در Firefox، اتصال واقعی به Telegram و رفتار extension در Chrome. این موارد در sandbox قابل اجرا نیستند.

**وضعیت ریپو:** هیچ تغییری در workspace اعمال نشده و commit/push انجام نشده. تغییرات فقط در `/tmp/ct-fix` و patch بالا هستند.

---

## ۸. تحلیل لاگ‌های کاربر و فیکس SNI (نسخه ۲)

**نکته درباره لاگ:** فایل append-only است و حالت پروکسی در آن ثبت نمی‌شود. مسیر هر خط را تگ `source` مشخص می‌کند: `tls-socket` = CONNECT و `socks5-tls-socket` = SOCKS5. طبق گفته‌ی شما:
- فایل کوچک فقط HTTP بوده. سه خط SOCKS در ۲۰:۰۲:۳۲ تا ۲۰:۰۳:۰۲ هم در آن هست. احتمالاً لحظه تغییر تنظیمات است و باید تأیید شود.
- فایل بزرگ با تکرار فایل کوچک شروع می‌شود، سپس فاز «فقط SOCKS» و بعد «هر دو» می‌آید.

| فاز | بازه | مسیر | نتیجه |
|---|---|---|---|
| HTTP | ۲۰:۰۱:۲۶ تا ۲۰:۰۱:۳۹ | CONNECT | فقط ECONNRESET (قطع از سمت Firefox)، بدون خطای گواهی |
| SOCKS | ۲۰:۰۹:۲۸ تا ۲۰:۱۰:۱۴ | SOCKS5 | همه `bad certificate` |
| هر دو | ۲۰:۱۰:۱۶ تا ۲۰:۱۰:۵۴ | هر دو | CONNECT: ECONNRESET روی `zws4`؛ SOCKS5: `bad certificate` |

**یافته‌ها:**
1. **SOCKS5 (حدود ۹۰ خط):** همه `bad certificate` (alert 42) هستند، و مقصد آن‌ها IP است (مثل `34.102.169.172`, `151.101.1.91`، و حدود ۵۰ بار `149.154.167.99` که IP دیتاسنتر تلگرام است). Firefox با DNS محلی به IP وصل می‌شود، پس target سوکس IP است. گواهی MITM هم برای همان IP صادر می‌شد و نام SNI (hostname) را پوشش نمی‌داد، پس Firefox رد می‌کرد. تست BUG-19 همین خطا را بازتولید کرد (`ERR_TLS_CERT_ALTNAME_INVALID`). **این باگ اصلی جدید بود و فیکس شد.** فیکس BUG-17 به‌تنهایی برای تلگرام روی SOCKS کافی نبود.
2. **CONNECT (`tls-socket`):** هیچ خطای trust یا گواهی ندارد. CA و گواهی‌ها کار می‌کنند. فقط `read ECONNRESET` دیده می‌شود، یعنی قطع از سمت Firefox.
3. **`zws4/zws4-1.web.telegram.org` روی CONNECT (حدود ۵۰ خط، ۲۰:۱۰:۱۶ تا ۲۰:۱۰:۵۴):** ECONNRESET در فاز `request`، و هیچ `ws-upgrade` یا `ws-socket` نیست. یعنی handshake WebSocket قبل از 101 کامل نشده و کلاینت قطع کرده. tweb timeout اتصال ۷.۵ ثانیه دارد (منبع: کد عمومی tweb). احتمالاً handshake از extension دیر برمی‌گردد. **جانبی است و دست نزدم.** برای بررسی: کنسول service worker در `chrome://extensions` و `host-error.log`.
   - توجه: اگر کلاینت قبل از handshake قطع شود، نتیجه بی‌صدا دور ریخته می‌شود (`ws/index.js`، مسیر `settled`)، پس خطای handshake لاگ نمی‌شود.
4. **ECONNRESET های دیگر** (۲۰:۰۱، telemetry، google): قطع عادی Firefox و نویز.
5. **`host-error.log`** در این دو فایل نیست. کرش RST (باگ B) آنجا ثبت می‌شد.

**فیکس در کپی (`socks5/index.js`):**
- `SNICallback`: گواهی بر اساس SNI صادر می‌شود، و اگر SNI نباشد به target برمی‌گردد.
- authority درخواست بعد از handshake از SNI ساخته می‌شود (`sniName:port`). پس URL upstream هم hostname است. قبلاً `https://IP/...` می‌شد که برای Chrome هم گواهی معتبر نداشت.
- فراخوانی `handleDecryptedHttpStream` به رویداد `secure` منتقل شد.
- تست BUG-19: قبل از فیکس ✖ (`ERR_TLS_CERT_ALTNAME_INVALID`)، بعد از فیکس ✔.

**نتیجه‌ها:** `bugs.test.cjs` ۲۱ از ۲۱، کل suite ۱۶۱ از ۱۶۱، syntax پاس، و `git apply --check` روی ریپو موفق. patch جدید: `files/main-fixes.patch` (جایگزین `phase1-fixes.patch`).

**راه‌حل موقت در Firefox:** گزینه «Proxy DNS when using SOCKS v5» را روشن کنید (`network.proxy.socks_remote_dns = true`). Firefox در این حالت hostname را به SOCKS می‌فرستد و گواهی تطابق دارد. این فقط مشکل SNI را پوشش می‌دهد. WebSocket روی SOCKS فقط در کپی فیکس شده است.

**فیکس‌نشده (جانبی، طبق درخواست):** کوکی‌ها، `Connection: close`، keygen همگام، backpressure، drop بافر، redirect، Origin در WebSocket، احراز پروکسی، محل کلید CA، CORS در مسیر پلین، `killStaleListenerOnPort`، فایل JSON ردیابی‌شده در git، و بررسی handshake مربوط به `zws4`.

---

## ۹. وضعیت فعلی (به‌روز)

- **branch:** `fix/tunnel-socks5-ws-sni-cookie` روی origin، commit `db885db`. `main` تغییر نکرده و merge نشده.
- **فیکس‌ها:** WSS روی SOCKS5 (`upgrades`)، کرش RST، SNI در گواهی SOCKS5، و ارسال Cookie کلاینت.
- **کوکی:** `extension/background.js` هدر `cookie` را از `fetch` جدا می‌کند و با session rule از `declarativeNetRequest` (`modifyHeaders`، `set`) ست می‌کند. rule فقط برای `xmlhttprequest` این افزونه (`initiatorDomains: [chrome.runtime.id]`) و host همان درخواست است. بعد از resolve شدن `fetch` پاک می‌شود. `manifest.json` مجوز `declarativeNetRequest` گرفت.
- **تست:** `bugs.test.cjs` ۲۳ از ۲۳؛ کل suite ۱۶۳ از ۱۶۳ (کپی `/tmp/ct-fix` و کپی تازه با `patch -p1`). BUG-20 و BUG-21 روی کد اصلی قرمز و روی فیکس سبز هستند.
- **تأیید نشده:** رفتار واقعی Chrome (`initiatorDomains` با id افزونه و اعمال DNR روی fetch سرویس‌ورکر؛ مستندات این را می‌گویند ولی تست واقعی نشده)، Firefox، Telegram، redirect به host دیگر، و همزمانی کوکی‌های متفاوت برای یک host (کد دارد، تست ندارد).
- **باز:** `Set-Cookie` (پاسخ سرور به کلاینت نمی‌رسد)، کوکی روی WebSocket، و بقیه موارد جانبی در بخش ۵.
- **ابزارهای validation:** `secret_scanning`، `parallel_validation`، `code_review`، `codeql_checker` در این session در دسترس نبودند. اسکن دستی روی الگوهای رایج secret انجام شد و یافته‌ای نداشت. CodeQL و review اجرا نشد.

