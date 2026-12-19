# إضافة DeepSeek Harness على الهارنس 0.3.0-rc.4
المسؤول: twuijri · الفرع: feat/dsh-plugin-dsh-0-3-0 · الحالة: review

## المشكلة والهدف
- **المشكلة:** هارنس المالك حدّث نفسه إلى **0.3.0-rc.4** (صدر 2026-12-17) وصار يرفض الإضافة:
  «incompatible with DSH 0.3.0-rc.4 (requires engines.dsh 0.2.2-rc.5)». الإضافة `@core-hub/dsh-plugin` 1.1.11 (ADR 0033) مثبّتة على 0.2.2-rc.5 فقط.
- **الهدف:** الإضافة تتحمّل وتشتغل على 0.3.0-rc.4 بنفس ما كانت تسويه: موديلات الهب في الهارنس، `/hermes` و`corehub_ask_agent`، ربط الجهاز (`files` و`apps`)، ومهام الشاشة. بدون أي تغيير في واجهة الهب أو عقده.

## القرار والموافقات
- **`engines.dsh` = `0.3.0-rc.4` بالضبط.** الهارنس يقرأ `engines.dsh` كمدى SemVer (مرجع مهارته `dsh-doc/references/dsh-version.md`): يقترح مدى أدناه النسخة الشغالة، مثل `^0.3.0-rc.4` اللي يقبل 0.3.0-rc.5 و0.3.0 وحتى 0.3.9 لكن مو 0.4.0. ما وسّعنا: الطلب كان التثبيت الدقيق، وتجربة 0.2.2-rc.5 ← 0.2.3 أثبتت إن نسخة rc/alpha وحدة تقدر تشيل API نستخدمه. **قرار للمالك:** هل نوسّع إلى `^0.3.0-rc.4` عشان التحديث التلقائي للهارنس ما يقفل الإضافة كل مرة؟ (الثمن: نسخة تكسر شيء تتحمّل بدون فحص.)
- **رقم الإصدار باقٍ 1.1.11:** ما نُشر على npm قبل، وما في شيء يجبر رقم جديد. **تنبيه:** 1.1.11 صار معناه «للهارنس 0.3.0-rc.4»؛ ملف `core-hub-dsh-plugin-1.1.11.tgz` القديم (لـ 0.2.2-rc.5) اللي بُني محليًا ما يطابق هذا.
- **لا تغيير في الهب ولا العقد ولا بيانات الربط:** معرّف الصف `corehub`، و`link.json` ومجلد البيانات، وشكل تقرير الجهاز (`devices.update`) وأجوبة الطلبات، كلها كما هي.
- **قرار المالك (2026-12-19): نشر npm تلقائي بالكامل بعد أول نسخة.** النسخة الأولى (1.1.11) فقط تُرحَّل بسر `NPM_STAGE_TOKEN` (توكن جديد للترحيل فقط حُفظ اليوم وينتهي 2026-12-26) ويعتمدها المالك يدويًا مرة وحدة. بعد اعتمادها يضبط المالك Trusted Publisher في npmjs.com (المالك `twuijri`، المستودع `core-hub`، سير العمل `dsh-plugin-npm.yml`، بدون environment)، ثم يُحذف سر `NPM_STAGE_TOKEN` وتوكن npm، وكل إصدار بعدها ينشر نفسه تلقائيًا (`npm publish --provenance` عبر OIDC) بدون أي اعتماد يدوي.
- لا دمج ولا وسم ولا نشر npm ولا تشغيل سير عمل النشر من المساعد.

## العقد (ما تغيّر في packages/contracts، أو «لا شيء»)
لا شيء.

## الملفات والتأثير
**ما قرأناه:** كل أدلة الترقية من `v0.2.2-rc.5/` (اللي تصف الانتقال من rc.5 للي بعدها) إلى `v0.3.0-rc.2/` في `@deepseek-ai/dsh/docs/upgrade-guide/` (لا يوجد دليل لـ rc.3 ولا rc.4)، ومهارة `dsh-upgrade-plugin`، وملاحظات الإصدارات على GitHub من 0.2.3-alpha.1 إلى 0.3.0-rc.4، وتعريفات الأنواع المنشورة في 0.3.0-rc.4 لكل خدمة تستخدمها الإضافة.

**اللي أثّر علينا وصلّحناه:**
- `packages/dsh-plugin/src/core.ts` (`harnessMcp().tools`، حوالي السطر 665): `this.tools?.definitions()` → `this.tools?.getAll()` داخل `safe(…)`. الدليل `v0.2.3-alpha.2/tool-registry-roots`: «`schemas()` and `definitions()` have no replacement: `ctx.tools.getAll()` lists the root's entries». `getAll()` بدون نطاق يقرأ الجذر غير المحدد النطاق، وهو الأصلي (`tool-registry-native` في dsh-base)، وأدوات مدير MCP تتسجل بدون نطاق؛ ولو ما في جذر يرمي `TOOL_REGISTRY_UNAVAILABLE` فنرجّع قائمة فاضية بدل تقرير فاشل.
- `packages/dsh-plugin/src/programs.ts`: دالة جديدة صافية `serverTools(entries, server)` (حوالي السطر 78) تحوّل مدخلات السجل إلى أدوات البرنامج: تشيل البادئة `mcp__<server>__`، تتجاهل `load_tools`، اسم واحد مرة وحدة، الوصف ≤ 2000 حرف، و`input_schema` من `parameters` (أو `{type: object}`). نفس البيانات اللي كانت توصل الهب.
- `packages/dsh-plugin/src/host.ts` (حوالي السطر 65): نوع `ToolRegistry` صار فيه `getAll()` بدل `definitions()`، مع شرح الجذور.
- `packages/dsh-plugin/src/screen.ts` (`screenPatch` حوالي السطر 170، `SCREEN_BUNDLES`، `computerUseInstalled`): بروفايل مهام الشاشة:
  - صفوف `tool-executor-native/ptc` صارت `tool-registry-native/ptc` (نفس الدليل). على 0.3.0-rc.4 الصفوف القديمة تطلع `patch: entry "tool-executor-ptc" not found` ويبقى جذر PTC مطفي (مجرّب، تحت).
  - الحزمة `@deepseek-ai/dsh-cua-bundle` انشالت في 0.3.0-rc.1 (`v0.3.0-rc.1/cua-bundle-retired`). صار البروفايل `dsh-base` + `dsh-headless` فقط، والـ patch يدخل صفوف Computer Use مثل ما يسوي ترحيل الهارنس نفسه (`ui-cua` مع `enabled: true`، ومجموعة `cua-runtime` فيها `cua-provider-registry` و`cua-macos` بـ`agentPreset: false` و`screenshotTarget` كما كان). ما أضفنا صفوف المعاينة والحركات (ما لها لزوم بدون واجهة).
  - `computerUseInstalled()` يدور على `@deepseek-ai/dsh-cua-macos` بدل الحزمة الملغاة.
- `packages/dsh-plugin/package.json`: `engines.dsh` = `0.3.0-rc.4`.
- `packages/dsh-plugin/README.md`: «Supported harness versions» (0.3.0-rc.4، Node 24.22.3+، الانتقال من 0.2.2-rc.5)، وصف المهام بالجذر PTC، والحدود: وضع **Chat** المدمج يعطي وكيله بحث الويب والجلب فقط (`v0.3.0-rc.2/chat-tools`)، فـ`corehub_ask_agent` يطلع في الوضع العادي مو في Chat.
- `.github/workflows/dsh-plugin-npm.yml` (نطاق إضافي بقرار المالك): لو السر `NPM_STAGE_TOKEN` موجود → نفس سلوك اليوم (`npm stage publish <tgz> --access public` بالتوكن، للنسخة الأولى فقط)؛ لو مو موجود → `npm publish <tgz> --access public --provenance` مباشرة عبر النشر الموثوق (OIDC، `id-token: write`)، بدون ترحيل ولا اعتماد. حارس «النسخة موجودة على npm → تخطَّ» باقٍ، والمشغّلات (وسم `v*` على `main`، أو تشغيل يدوي على `main` فقط) كما هي. الوظيفة صار اسمها `publish` («Put the plugin on npm») بدل `stage`؛ ما هي فحص مطلوب في طلبات الدمج (سير العمل ما يشتغل على PR).
  - **نسخة npm:** الخطوة تضمن npm ‏11.15.0 أو أحدث (تثبّت `npm@11` لو أقدم)، و`npm stage publish` يحتاج 11.15.0 والنشر الموثوق بـ`npm publish` يحتاج 11.5.1، فالحد الأدنى يغطي الاثنين. Node من `.nvmrc` (`24`)؛ محليًا Node 24.24.0 يجي معه npm ‏11.21.3.
- `docs/RELEASING.md` (قسم «The DeepSeek Harness plugin on npm»): الوضعان، وخطوات التحويل للتلقائي.
- `packages/dsh-plugin/README.md` (فقرة Updates): كل إصدار بعد الأول ينزل npm تلقائيًا.
- تعليقات فقط: `src/names.ts`، `src/client/harness-ui.d.ts`، `src/client/index.ts`.
- الاختبارات: `tests/programs.test.ts` (اختباران لـ`serverTools`)، `tests/screen.test.ts` (الصفوف الجديدة وحزم البروفايل).

**اللي راجعناه وما يمسنا (أو ما يحتاج تغيير):**
- `cordis-emit-error-isolation` و`cordis-listener-removal-snapshot`: الإضافة ما تستدعي `ctx.emit()`، ومستمعاتها (`llm-pi-ai/request-headers` كـwaterfall يرجّع `next()`، `loader/volatile-update`، `mcp-manager/status`، `user-questions/request`) ما تشيل نفسها أثناء الإرسال. توقيعات الأحداث الأربعة نفسها في تعريفات rc.4.
- `client-packages-dynamic-plugins`: `require('@deepseek-ai/dsh-client-ui-primitives')` من جدول الوحدات باقٍ مدعوم (التزام في الدليل). `react-19-client-runtime`: `@types/react` عندنا ^19.3، و`useRef` بقيمة أولية، ولا API محذوف. جمّعنا النصف المتصفحي مقابل تعريفات primitives الحقيقية في rc.4: كل المكوّنات الـ18 موجودة وما طلع خطأ غير خطأ `any` ضمني سببه نسخة `react` ثانية تحت مجلد الهارنس (مو في الكود). الفتحات `conversation.chat.commandview` و`plugins.bundle.config` و`plugins.row.config` وخدمة `pluginNavigation.openBundle` موجودة، و`CommandNode` فيه `name/args/outcome` كما نقرأ.
- `commands.register`، `configEditor` (`documentPath/entries/configuration/edit`)، `connection.fetch.register`، `jobs.start` (`kind/label/owner/toolCall/outputLimitBytes/run`)، `mcpManager.list()`، `ToolExecution.rootCallId`، و`tools.execute({calls, signal})`: نفس الأشكال في rc.4.
- جلسات `SessionStore/SessionData`، و`ctx.agents` بدل مصنع agent-loop، و`dsh-session-projection`، وui-slots كإضافات، و`fileAddressFor`: الإضافة ما تستخدم أي منها.
- `headless-session-preset` و`unrecorded-session-preset`: مهام الشاشة تبدأ جلسة جديدة ولا تستأنف. `--approval-policy never` باقٍ في `dsh headless --help`.
- `cua-default-enabled` و`computer-use-skill` و`cua-system-input-default`: بروفايلنا يشغّل `ui-cua` صراحةً؛ المهارة المدمجة `computer-use` تبقى على الافتراضي.
- `cordis-root-and-intercept-metadata` و`cordis-loader-entry-validation` (Cordis 4.0.0-rc.12): أدلتها في `v0.2.2-rc.2/rc.3`، يعني قبل rc.5 اللي كانت الإضافة عليه أصلًا.

## الفحوص (الأوامر ونواتجها الفعلية)
بيئة: Node v24.21.0 + pnpm 12.5.1 للمستودع؛ Node v24.24.0 (nvm) للهارنس لأنه يطلب `^24.22.3 || >=26.13.1`.

```
$ pnpm --filter @core-hub/dsh-plugin typecheck            # exit=0
$ npx vitest run --maxWorkers=2                             # packages/dsh-plugin
 Test Files  15 passed (15)
      Tests  102 passed (102)
$ npx eslint packages/dsh-plugin                            # exit=0
$ pnpm typecheck                                            # الجذر، exit=0
$ pnpm contracts:check-clients
check-clients  OK — 1189 client file(s) scanned, 289 contract path(s) known.
$ pnpm version:check
version: 1.1.11 everywhere (11 places)
$ pnpm --filter @core-hub/dsh-plugin pack:harness
dsh-plugin pack: core-hub-dsh-plugin-1.1.11.tgz (9 files, 461837 bytes)
  shasum 28ce4d6167f8b6f261c08119f88ddcc450344eb1
```

**سير عمل npm** (ما تشغّل؛ يشتغل على `main` أو وسم فقط وتشغيله قرار المالك):
```
$ ~/.cache/actionlint-1.7.12/actionlint .github/workflows/dsh-plugin-npm.yml .github/workflows/publish-release.yml
actionlint exit=0
$ python3 -c "import yaml; …"
yaml ok, jobs: ['publish'] perms: {'contents': 'read', 'id-token': 'write'}
$ npx prettier --check docs/RELEASING.md .github/workflows/dsh-plugin-npm.yml
All matched files use Prettier code style!
$ npm -v                                   # Node 24.24.0
11.21.3
$ NPM_CONFIG_USERCONFIG=/dev/null npm publish core-hub-dsh-plugin-1.1.11.tgz --access public --dry-run
npm notice Publishing to https://registry.npmjs.org/ with tag latest and public access (dry-run)
+ @core-hub/dsh-plugin@1.1.11
```
مسار OIDC الحقيقي (`--provenance` وتبادل التوكن) ما ينجرّب إلا على GitHub بعد ضبط Trusted Publisher.

**تجربة حقيقية مع الهارنس 0.3.0-rc.4:** `npm install @deepseek-ai/dsh@0.3.0-rc.4` في `~/.cache/dsh-dev/install-rc4`، و`DSH_HOME` معزول `~/.cache/dsh-dev/home-rc4` (لا `~/.dsh`)، وهب بديل محلي بشكل العقد على `127.0.0.1:47911` (HTTP + Socket.IO على `/rt/devices`، موديل مبرمج على البوابة)، وخادم MCP صغير بأداة `shout` عبر stdio. السكربتات في مجلد مؤقت خارج المستودع (انحذفت).

1. **قبل التعديل الرفض يتكرر:**
```
$ dsh plugin --profile web add <1.1.11 القديمة>
dsh: installation rejected: Plugin @core-hub/dsh-plugin@1.1.11 is incompatible with dsh 0.3.0-rc.4: requirements {"engines.dsh":"0.2.2-rc.5"}. …
```
2. **بعد التعديل التثبيت والتحميل:**
```
$ dsh plugin --profile web add core-hub-dsh-plugin-1.1.11.tgz
+ @core-hub/dsh-plugin file:…/core-hub-dsh-plugin-1.1.11.tgz
$ dsh --profile web --no-open --port 47311
dsh web: http://127.0.0.1:47311/?token=…            (ولا سطر disabling/skipping)
POST /api/corehub/state → {"ok":true,"value":{"version":"1.1.11",…,"servers":[{"name":"echo","state":"connected","profiles":["default"]}],…}}
```
   صفحة الإضافات: `@core-hub/dsh-plugin v1.1.11` بحالة **Running**، وصفحة Core Hub (React 19) ظهرت تحت الـREADME بحالة الربط والمجلدات والبرامج؛ ولا أخطاء في الكونسول.
3. **الربط والموديلات:** `POST /api/corehub/link` بكود ربط → `"Linked to http://127.0.0.1:47911 as Owner. … (1)"`؛ الهب سجّل `platform:"dsh"` و`model:"DeepSeek Harness 0.3.0-rc.4"`. صف المزوّد انكتب في `cordis.patch.yml` بالمفتاح البديل فقط (`Authorization: Bearer corehub-dsh-plugin`)، و**Core Hub → hub-model** ظهر في منتقي الموديلات.
4. **قائمة أدوات MCP (`getAll()`) في تقرير الجهاز:**
```
PATCH /devices/D1 … "programs":[{"id":"echo","name":"echo","profiles":["default"],"tools":[{"name":"shout","description":"Echo the text in capitals.","input_schema":{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}}],"source":"dsh"}]
```
5. **طلب `apps` حقيقي** (موافقة «مرة» من نافذة zenity على شاشة Xvfb معزولة):
```
respond RQ1 {"status":"fulfilled","result":{"state":"done","content":[{"type":"text","text":"HELLO FROM THE HUB!"}],"is_error":false},"error":null}
respond RQ2 {"status":"failed",…,"error":{"code":"unavailable","message":"\"echo\" has no tool \"nope\" now"}}
```
   وأعدناها على الحزمة النهائية (بعد prettier وREADME): `respond RQ4 {"status":"fulfilled",…"text":"FINAL BUILD!"…}`.
6. **`corehub_ask_agent` بالمشغّل الأحادي** (`dsh --profile headless --json`، الموديل `corehub/hub-model`):
```
{"type":"tool_call","callId":"call_1","tool":"corehub_ask_agent","input":{"message":"What is in my memory?"}}
{"type":"tool_result","callId":"call_1","status":"completed","result":"Hermes says: your memory holds the launch plan."}
{"type":"final",…,"reason":{"kind":"completed"},"text":"FINAL: Hermes says: your memory holds the launch plan."}
hub: POST /gateway/openai/v1/chat/completions Bearer hub_at_te…   tools ["corehub_agent_result","corehub_ask_agent"]
hub: run message [{"type":"text","text":"↪ DeepSeek Harness:\n\nWhat is in my memory?"}]
```
   المفتاح الحقيقي وصل البوابة من خطّاف `llm-pi-ai/request-headers`.
7. **في `dsh web` (متصفح بدون واجهة):** `/hermes What is in my memory?` طلع بطاقة «Hermes · Core Hub» بجواب الهب؛ رسالة عادية بموديل Core Hub في الوضع العادي استدعت `corehub_ask_agent` ورجعت `FINAL: Hermes says: …`؛ و`/corehub status` طلع بطاقة الحالة (الربط، المجلد، «Programs on for the hub: echo → default»).
8. **بروفايل مهام الشاشة (لينكس، بدون Computer Use):** `ScreenRunner.run` من المصدر الجديد:
```
RESULT {"state":"done","outcome":"FINAL: Error: unknown tool \"corehub_ask_agent\"",…}
$ dsh --profile corehub-screen --dump-config      # exit=0، بدون أي "not found"
- id: tool-registry-native … disabled: true
- id: tool-registry-ptc … disabled: false
- id: ui-cua / cua-runtime / cua-macos (agentPreset: false) / corehub-screen-consent
```
   (الموديل المبرمج يطلب أداة غير موجودة في هذا البروفايل؛ المهم إن البروفايل يتركّب والجلسة تخلص `completed`.) نفس الـpatch القديم على rc.4: `patch: entry "tool-executor-native" not found` و`"tool-executor-ptc" not found`، يعني جذر PTC يبقى مطفي بصمت، والهارنس رحّل `dsh-cua-bundle` لحاله.
9. **0.2.2-rc.5 يرفض النسخة الجديدة (متوقع)**، بـ`DSH_HOME` معزول مؤقت (انحذف بعدها):
```
dsh: installation rejected: Plugin @core-hub/dsh-plugin@1.1.11 is incompatible with dsh 0.2.2-rc.5: requirements {"engines.dsh":"0.3.0-rc.4"}. …
```

**لم يُجرَّب:** هب حقيقي مع الباب الخارجي، تشغيل Computer Use فعلي على ماك (مهمة شاشة كاملة مع `cua` والصورة)، تطبيق الهارنس المكتبي، نوافذ الموافقة في ماك وويندوز، التثبيت من npm وزر «Update»، والترقية في مكانها لبروفايل فيه النسخة القديمة (جرّبنا تثبيتًا جديدًا ثم remove/add للحزمة النهائية).

## المخاطر والرجوع
- **أي تحديث تلقائي جاي للهارنس (0.3.0-rc.5 أو 0.3.0) يقفل الإضافة من جديد** لأن `engines.dsh` دقيق. هذا قرار المالك فوق.
- **مهام الشاشة على ماك ما تجربت:** الصفوف منقولة من `dsh-web-app/cua.patch.yml` وترحيل الهارنس نفسه، لكن تشغيل `cua` داخل `run_code` بجذر PTC وموافقات التطبيقات تحتاج تجربة على جهاز المالك.
- **ملاحظة قديمة مو من هذا التغيير:** طلب `apps` معلّق يوصل لحظة تشغيل الهارنس، قبل ما يتصل خادم MCP، يرجع `"echo" has no tool "shout" now` (شفناها مرة في الاختبار، والتقرير الثاني بعد ثانية فيه الأداة). نفس السلوك كان مع `definitions()`.
- **النشر التلقائي:** بعد التحويل أي وسم `v*` على `main` ينشر نسخة عامة فورًا بدون مراجعة؛ ونسخة npm المنشورة ما تنحذف بعد ٧٢ ساعة (`npm deprecate` فقط). لو بقي السر بعد الاعتماد، الإصدار التالي يترحّل وينتظر اعتمادًا يدويًا (مو فشل).
- **الرجوع:** إرجاع الالتزام. الإضافة القديمة تبقى تشتغل على 0.2.2-rc.5 فقط.

## التسليم والخطوة التالية
- طلب دمج إلى `main` بالإنجليزية. لا دمج ولا وسم ولا نشر npm من المساعد.
- **المالك:** يقرر تثبيت `0.3.0-rc.4` بالضبط أو `^0.3.0-rc.4`؛ بعد الدمج يجرّب على جهازه مهمة شاشة وطلب `apps`.
- **أول نشر (قبل 2026-12-26 لأن التوكن ينتهي):** Actions → «DeepSeek Harness plugin to npm» → Run workflow على `main` (يرحّل 1.1.11 بالتوكن) → npmjs.com → Staged Packages → Approve (2FA) → Trusted Publisher (`twuijri` / `core-hub` / `dsh-plugin-npm.yml`، بدون environment) → حذف السر `NPM_STAGE_TOKEN` والتوكن. بعدها كل وسم `v*` على `main` ينشر بنفسه. (Trusted Publisher جديد لازم ينشر مرة خلال يومين وإلا يسقط.)
- مجلدا `~/.cache/dsh-dev/install-rc4` و`~/.cache/dsh-dev/home-rc4` باقيين للتجربة القادمة (ملف الإضافة المثبت فيهما كان في مجلد مؤقت وانحذف، فبروفايلاتهما تحتاج `add` من جديد).
