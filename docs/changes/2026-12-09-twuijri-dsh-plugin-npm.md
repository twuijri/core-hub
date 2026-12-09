# إضافة DeepSeek Harness على npm وتحديثها من الهارنس
المسؤول: twuijri · الفرع: feat/dsh-plugin-npm · الحالة: review

## المشكلة والهدف
- **سؤال المالك (2026-12-09):** «هل اضافة ديب سيك الحين موجودة تنزلها تحديثات مثل التطبيقات…».
- الجواب كان لا: الإضافة (`packages/dsh-plugin`، ADR 0033) تُبنى من المصدر وتُثبَّت كملف `.tgz`، والهارنس ما يحدّث إلا الإضافات المثبتة من السجل (npm): `updateBundle` و`listVersions` تشتغل لحزم السجل فقط، والمثبّت من ملف أو مسار ما له زر «Update».
- **الهدف:** الإضافة على npm باسم يكتبه الشخص في صفحة الإضافات، وصفحة الإضافات في الهارنس تعرض «Update» لما تنزل نسخة أحدث، مثل التطبيقات.

## القرار والموافقات
- **قرار المالك (2026-12-09):** النشر على npm. الحساب `twuijri` والمنظمة `core-hub` (الاسم `corehub` محجوز لغيره)، فالحزمة صارت **`@core-hub/dsh-plugin`** بدل `@corehub/dsh-plugin`.
- **معرّف الصف باقٍ `corehub`:** إعدادات الإضافة في `cordis.patch.yml` للبروفايل ومجلد الربط `$DSH_HOME/profiles/<p>/corehub/` ما يعتمدون على اسم الحزمة.
- **النشر مرحلي (staged) دائمًا:** المالك أنشأ سر `NPM_STAGE_TOKEN` (توكن دقيق لنطاق `@core-hub` يقدر يعمل `npm stage publish` فقط، ينتهي بعد ٧ أيام). النسخة المرحلية ما تصير عامة إلا لما يعتمدها المالك من npmjs.com (Staged Packages) مع 2FA. بعد أول نسخة: النشر الموثوق (OIDC من GitHub) وحذف التوكن. سير العمل جاهز للحالتين: لو السر موجود يستخدمه، ولو انحذف يدخل بالـ OIDC.
- **سير عمل مستقل:** `dsh-plugin-npm.yml` لا وظيفة داخل `publish-release.yml`، لأن النشر الموثوق يتحقق من اسم سير العمل اللي بدأ التشغيل (وثائق npm: «validation checks the calling workflow's name»).
- **ملف الإضافة على إصدار GitHub:** وظيفة `dsh-plugin` جديدة في `publish-release.yml` تبني `core-hub-dsh-plugin-X.Y.Z.tgz` وتلصقه بالإصدار (للتثبيت بدون npm).
- **`engines.dsh` ما توسّع:** يبقى `0.2.2-rc.5` فقط (الدليل في الفحوص). الهارنس 0.2.3-alpha.4 شال `ctx.tools.definitions()` اللي نستخدمه لأدوات خوادم MCP (`apps`)؛ النقل إلى `getAll()` مهمة لاحقة بسجلها.
- **حذف الاعتماديات التطويرية من الحزمة المنشورة:** `pnpm pack` كان يحوّل `workspace:*` إلى `"@corehub/contracts": "1.1.11"` داخل `devDependencies`، وهذا اسم في نطاق `@corehub` اللي مو لنا على npm. صار `pack:harness` يستخدم `scripts/pack.mjs` (‏`npm pack` على نسخة مرحلية من الملفات) و`package.json` في الحزمة بدون `devDependencies` ولا `scripts`. جرّبنا أولًا خطّاف `beforePacking` عبر ملف pnpmfile، وpnpm 12.5.1 ما طبّقه بأي خيار (`--config.pnpmfile` و`--config.global-pnpmfile`)، و`--pnpmfile` رُفض.
- **ما في هذا الطلب:** زر «Install in DeepSeek Harness» في تطبيق سطح المكتب (سحب وإفلات أو اختيار ملف): طلب دمج لاحق.
- لا دمج ولا وسم ولا تشغيل لسير عمل النشر من المساعد؛ المالك يقرر.

## العقد (ما تغيّر في packages/contracts، أو «لا شيء»)
لا شيء.

## الملفات والتأثير
- `packages/dsh-plugin/package.json`: الاسم `@core-hub/dsh-plugin`، و`repository` (مع `directory`) و`homepage` و`bugs` و`keywords` و`publishConfig.access: public`، و`pack:harness` = `pnpm build && node scripts/pack.mjs`. الإصدار نفسه (1.1.11) والترخيص Apache-2.0.
- `packages/dsh-plugin/scripts/pack.mjs` (جديد): يجمع `files` و`LICENSE` الجذر و`package.json` نظيف، يرفض أي `workspace:` في الاعتماديات اللي تنثبت، ويطبع `shasum` و`integrity`.
- `packages/dsh-plugin/cordis.patch.yml`: `name: '@core-hub/dsh-plugin'` (المعرّف `corehub` كما هو).
- `packages/dsh-plugin/src/client/product.ts`: الاسم الاحتياطي `@core-hub/dsh-plugin` (البناء يكتب الاسم من `package.json`).
- `packages/dsh-plugin/README.md`: التثبيت بالاسم من صفحة الإضافات أو `dsh plugin --profile <p> add @core-hub/dsh-plugin`، التحديث بزر الهارنس، الملف للتثبيت بدون npm، الانتقال من الاسم القديم، وحالة 0.2.3-alpha.4. روابط ADR وRELEASING صارت مطلقة لأن صفحة npm تعرض الـREADME.
- `.github/workflows/dsh-plugin-npm.yml` (جديد): «DeepSeek Harness plugin to npm»، وظيفة `stage` («Stage the plugin on npm»).
- `.github/workflows/publish-release.yml`: وظيفة `dsh-plugin` («DeepSeek Harness plugin»)، و`publish` تنتظرها وتلصق الملف بالإصدار.
- `docs/RELEASING.md`: صف الملف في جدول الإصدار، وقسم «The DeepSeek Harness plugin on npm».
- **من ثبّت الملف القديم** (`corehub-dsh-plugin-*.tgz`، الاسم `@corehub/dsh-plugin`): يشيله مرة ويثبت الجديد بالاسم. الربط يبقى: `dataDirOf` في `src/core.ts` يأخذ مجلد البيانات من مسار `cordis.patch.yml` للبروفايل + `corehub` (`COMMAND_NAME` = `PRODUCT.id`)، مو من اسم الحزمة. لا يُثبّت الاثنين معًا: كل واحد يدخل صف `corehub`.

## الفحوص (الأوامر ونواتجها الفعلية)
بيئة محلية: Node v24.21.0، npm 11.19.0، pnpm 12.5.1.

```
$ pnpm --filter @core-hub/dsh-plugin pack:harness
dsh-plugin build: dist (v1.1.11)
dsh-plugin pack: core-hub-dsh-plugin-1.1.11.tgz (9 files, 460274 bytes)
  shasum 285ca99526a92d98701a34cd3f7479213b0c2071
$ tar -tzf core-hub-dsh-plugin-1.1.11.tgz
package/LICENSE  package/dist/client.js  package/dist/index.js  package/dist/screen-consent.js
package/package.json  package/dist/index.js.map  package/dist/screen-consent.js.map
package/README.md  package/cordis.patch.yml
$ tar -xzOf core-hub-dsh-plugin-1.1.11.tgz package/package.json   # آخره
  "engines": { "dsh": "0.2.2-rc.5" }, … "peerDependencies": { "@deepseek-ai/schemastery": "~3.19.0" } }
  (لا devDependencies ولا scripts؛ dist/index.js يستورد node:* و@deepseek-ai/schemastery فقط)
```
قبل `pack.mjs` (‏`pnpm pack` مباشرة) كان في الحزمة: `"devDependencies": { "@corehub/contracts": "1.1.11", … }`.

```
$ pnpm --filter @core-hub/dsh-plugin typecheck     # exit=0
$ npx vitest run --maxWorkers=2                     # packages/dsh-plugin
 Test Files  15 passed (15)
      Tests  100 passed (100)
```

**تجربة حقيقية مع الهارنس 0.2.2-rc.5** (المثبّت سابقًا في `~/.cache/dsh-dev/install`، و`DSH_HOME` معزول في `~/.cache/dsh-dev/home-npm`، لا `~/.dsh`):
- `dsh plugin --profile headless add <tgz>`: `+ @core-hub/dsh-plugin file:…/core-hub-dsh-plugin-1.1.11.tgz`، وصارت في `dsh.profile.bundles`.
- **الانتقال من الاسم القديم:** ثبّتنا نسخة بالاسم `@corehub/dsh-plugin` في بروفايل `web`، وكتبنا `corehub/link.json` (ربط تجريبي إلى `http://127.0.0.1:9`، توكن وهمي) وإعدادات الصف (`folders`، `language: ar`). بعد `dsh plugin --profile web remove @corehub/dsh-plugin`: ‏`corehub/link.json` باقٍ (`-rw-------`) وإعدادات الصف في `cordis.patch.yml` باقية. بعد `add` للحزمة الجديدة وتشغيل `dsh --profile web --no-open --port 47311`، ردّ `POST /api/corehub/state`:
  ```
  {"ok":true,"value":{"version":"1.1.11","language":"ar",…,"linked":true,"link":{"hub":"http://127.0.0.1:9","user":"Tester",…,"status":"offline","detail":"websocket error"},…,"folders":[{"path":"…/profiles/web/corehub/shared","write":false}],…}}
  ```
  والصفحة تحمّل `plugins/??@core-hub/dsh-plugin/client.js` (النصف المتصفحي بالاسم الجديد). التوكن ما ظهر في الرد.
- ملاحظة: `dsh --profile headless "/corehub status"` ما ينفّذ أوامر السلاش، يرسل النص للموديل (رُفض بمفتاح وهمي)، فالتحقق كان عبر `dsh web`.
- **لم يُجرَّب:** زر «Uninstall» في صفحة الإضافات (هل يمسح إعدادات الصف؟) — جرّبنا الإزالة بالأمر فقط. والتثبيت من npm نفسه وزر «Update» ما يتجربون قبل ما تنعتمد أول نسخة.

**الهارنس 0.2.3-alpha.4** (`npm install @deepseek-ai/dsh@0.2.3-alpha.4` في `~/.cache/dsh-dev/install-a4`، `DSH_HOME` معزول `~/.cache/dsh-dev/home-a4`):
```
$ dsh plugin --profile web add core-hub-dsh-plugin-1.1.11.tgz
dsh: installation rejected: Plugin @core-hub/dsh-plugin@1.1.11 is incompatible with dsh 0.2.3-alpha.4: requirements {"engines.dsh":"0.2.2-rc.5"}. …
dsh: restored package.json, pnpm-lock.yaml, and node_modules.
```
بإعفاء النسخة المحددة في البيئة المعزولة فقط (`dsh plugin --profile web allow-version … --accept-risk`) تحمّلت الإضافة وردّ `/api/corehub/state` بـ`{"ok":true,…}` والصفحة حمّلت `@core-hub/dsh-plugin/client.js`. لكن تعريفات `@deepseek-ai/dsh-tools`:
```
rc.5     lib/types/index.d.ts:102:    definitions(scope?: ScopeKey, toolSet?: ResolvedToolSet): readonly ToolDefinition[];
alpha.4  (لا definitions؛ فيه getAll(scope?: ScopeKey) في السطر 169)
```
ودليل الترقية `v0.2.3-alpha.2/tool-registry-roots`: «`schemas()` and `definitions()` have no replacement». الإضافة تستدعي `this.tools?.definitions()` في `src/core.ts` (أدوات خادم MCP لطلبات `apps`)، فتنكسر هناك. أدلة أخرى تمسّنا محتمل: `v0.2.3-alpha.3/tool-call-parent`، `react-19-client-runtime`، `client-packages-dynamic-plugins` (‏ui-primitives صارت إضافة؛ `require('<package>')` يبقى يشتغل حسب الدليل)، و`node-24-22-3` (الهارنس يطلب Node ‏24.22.3+). **القرار: `engines.dsh` يبقى `0.2.2-rc.5`.**

```
$ NPM_CONFIG_USERCONFIG=/dev/null npm stage publish ./core-hub-dsh-plugin-1.1.11.tgz --access public --dry-run
npm warn stage This command requires you to be logged in to https://registry.npmjs.org/ (dry-run)
npm notice Staging to https://registry.npmjs.org/ with tag latest and public access (dry-run)
+ @core-hub/dsh-plugin@1.1.11 (staged)
$ npm view @core-hub/dsh-plugin version
npm error 404 …                 # الاسم ما انحجز بعد
$ pnpm typecheck                 # الجذر، exit=0
$ pnpm contracts:check-clients
check-clients  OK — 1189 client file(s) scanned, 289 contract path(s) known.
$ pnpm version:check
version: 1.1.11 everywhere (11 places)
$ npx eslint packages/dsh-plugin                  # exit=0
$ npx prettier --check packages/dsh-plugin .github/workflows/dsh-plugin-npm.yml .github/workflows/publish-release.yml docs/RELEASING.md docs/changes/2026-12-09-twuijri-dsh-plugin-npm.md
All matched files use Prettier code style!
```
سير العمل نفسه ما تشغّل (لا يُشغَّل إلا على `main` أو وسم، وتشغيله قرار المالك)؛ الملفان تحققنا أنهما YAML صالح فقط، وCI يفحص الباقي.

## المخاطر والرجوع
- **اسم الحزمة تغيّر:** من ثبّت الملف القديم يحتاج إزالة وتثبيت مرة واحدة (مكتوب في README). الربط والإعدادات يبقون (مجرّب بالأمر).
- **التوكن المرحلي ينتهي بعد ٧ أيام (حوالي 2026-12-16):** لو ما انتقلنا للنشر الموثوق قبلها، تشغيل الوسم القادم يفشل بخطأ مصادقة في وظيفة npm فقط؛ إصدار GitHub ما يتأثر (سير عمل منفصل).
- **الإثبات المرحلي مع provenance غير موثّق في npm:** لو رفض npm الإثبات مع `stage publish` تحت OIDC، الحل `NPM_CONFIG_PROVENANCE=false` (مكتوب في RELEASING).
- **وظيفة `dsh-plugin` في الإصدار مطلوبة:** فشل بناء الإضافة يوقف إنشاء إصدار GitHub (مثل أي ملف آخر في الإصدار).
- **الرجوع:** إرجاع الالتزام. نسخة npm المعتمدة ما تنحذف بعد ٧٢ ساعة (سياسة npm)؛ يكفي `npm deprecate` لو لزم.

## التسليم والخطوة التالية
- طلب دمج إلى `main` بالإنجليزية. لا دمج ولا وسم ولا تشغيل لسير العمل من المساعد.
- **المالك بعد الدمج:**
  1. Actions → «DeepSeek Harness plugin to npm» → Run workflow على `main` (يرحّل 1.1.11 ويحجز الاسم).
  2. npmjs.com → `@core-hub/dsh-plugin` → Staged Packages → Approve (2FA).
  3. إعداد Trusted Publisher: ‏`twuijri` / `core-hub` / `dsh-plugin-npm.yml` بدون بيئة، ثم حذف سر `NPM_STAGE_TOKEN` والتوكن من npmjs.com (خلال يومين من إعداده يلزم نشر واحد، وإلا يسقط).
  4. في الهارنس: إزالة `@corehub/dsh-plugin` وتثبيت `@core-hub/dsh-plugin` بالاسم.
- **لاحقًا (طلبات منفصلة):** دعم الهارنس 0.2.3-alpha.4+ (نقل `definitions()` إلى `getAll()` ومراجعة بقية أدلة الترقية)؛ زر «Install in DeepSeek Harness» في تطبيق سطح المكتب.
