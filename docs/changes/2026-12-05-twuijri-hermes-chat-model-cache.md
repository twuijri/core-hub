# موديل كل رد في محادثات القنوات، ومؤشر ذاكرة الطلبات المؤقتة
المسؤول: twuijri · الفرع: feat/hermes-chat-model-cache · الحالة: review

## المشكلة والهدف
- المالك (2026-11-28): أسلوب الرد في تليجرام تغيّر وما يقدر يعرف من الهب أي موديل ردّ عليه، هل الأساسي أو
  الاحتياطي. طلب أن يظهر تحت كل رد في محادثة القناة داخل الهب الموديل اللي كتبه، عشان يقيّم الرد.
- المالك (2026-12-05): «شف المميزات الجديدة [في هرمز v0.23.5/v0.23.6] والي يفيدنا بالهب نبنيله واجهه».

## القرار والموافقات
القرار في `docs/contracts/DECISIONS.md` §158. باختصار:
- هرمز لا يخزّن موديلًا لكل رسالة (جدول `messages` بلا عمود موديل حتى v0.23.6)، وموديل الجلسة عنده لا يتغير
  عند النزول للاحتياطي (يتغير فقط بتبديل صريح)، فعرضه كان سيضلّل في الحالة نفسها التي اشتكى منها المالك. لذلك
  لم يُبنَ العرض عليه.
- خطّاف `on_session_end` في هرمز يحمل `model=agent.model` في نهاية كل دور، من v2026.9.14 إلى v0.23.6، والنزول
  للاحتياطي يبدّل `agent.model` أثناء الدور ويُعاد للأساسي في بداية الدور التالي. فإضافة الهب في البوابة
  (`corehub-bridge` 1.1) صارت ترسل `model` و`at` (ساعة هرمز) مع `turn_ended`، والهب يحفظها في جدول جديد
  `channel_turn_models`، وكل رد يأخذ موديل دوره: أول دور انتهى عند وقت الرد أو بعده (بوقت هرمز الدقيق
  بالمللي ثانية، لا `created_at` المقرّب للثانية)، وبحد أقصى ست ساعات. ما لا يُعرف يبقى `null`، بلا تخمين.
- مؤشر ذاكرة الطلبات المؤقتة: من v0.23.6 يرسل هرمز `usage.cache_warm_until` مع نهاية كل دور. الهب يحفظه مع
  سياق الجلسة، وتفاصيل حلقة السياق تقول «دافئة N د أخرى (حتى الساعة)» أو «باردة»، والحلقة عليها نقطة خضراء
  ما دامت دافئة. هرمز أقدم لا يقول شيئًا، فلا يظهر شيء.
- استُبعد الآن (موثّق في §158): المحادثات الجماعية في هرمز (`groups.*`، فكرة غرف الهب نفسها)، و`/undo` مع
  `/rollback`، و`/mute`. كل واحد منها تغيير مستقل؛ `/mute` من الهب يعني الكتابة في ملف هرمز الداخلي
  `.chat_mutes.json`، وهذا لا يفعله الهب.

## العقد (ما تغيّر في packages/contracts، أو «لا شيء»)
إضافات اختيارية فقط، و`pnpm contracts:compat` سليم ضد v1.1.10:
- `ChannelMessage.model` (`string|null`).
- `ChannelBridgeEvent.model` و`.at`.
- `ContextUsage.cache_warm_until` (`date-time`) في `openapi.yaml` وفي `events/common.schema.json`.
- قرار §158.

## الملفات والتأثير
- الخادم: `sessions/channel-turn-models.ts` (جديد)، `sessions/schema.ts` (جدول جديد) و`drizzle/0035_channel_turn_models.sql`
  (ترحيل إضافي غير هادم)، `sessions/channel-sends.ts`، `sessions/channel-conversations.ts`، `sessions/index.ts`،
  `agents/channel-bridge/plugin.ts` و`bridge.ts`، `agents/adapters/hermes-tui.ts` و`types.ts`، `agents/ports.ts`،
  `agents/runner.ts`، `sessions/ports.ts`، `sessions/run-reducer.ts`، `sessions/engine.ts`، `sessions/mappers.ts`.
- الويب: `chat/ChannelConversationView.tsx` (سطر «أجاب <model>» تحت الرد بنص موجود أصلًا)، `chat/ContextRing.tsx`
  و`ChatScreen.tsx`، `styles/chat.css`، نصّان جديدان في `i18n/ar.json` و`i18n/en.json`.
- الإضافة تُكتب من جديد عند إقلاع الهب، والبوابة تحمّلها عند تشغيلها التالي (يحدث عند تحديث الصورة).

## الفحوص (الأوامر ونواتجها الفعلية)
مصدر هرمز (MIT) عند الوسوم: جدول `messages` بلا عمود موديل حتى v0.23.6؛ `update_session_model` يُستدعى فقط من تبديل
الموديل الصريح (`hermes_cli/cli_model_switch_mixin.py`)؛ `on_session_end` يحمل `model=agent.model` في
`agent/turn_finalizer.py` عند v2026.9.14 وv0.23.6؛ `_restore_primary_runtime` في بداية الدور (`agent/turn_context.py`)؛
`Usage.cache_warm_until` في `tui_gateway/contracts/common.py` عند v0.23.6 فقط (غائب في v0.23.4 وv0.23.5).
```
$ pnpm contracts:lint → OK (تحذير واحد قديم في السطر 7898، ليس من هذا التغيير)
$ pnpm contracts:compat → OK — no breaking change against v1.1.10
$ pnpm contracts:check-clients → OK — 1187 client file(s) scanned
$ pnpm migrations:guard → OK — no breaking change against v1.1.10 (35 migrations, 1 new)
$ pnpm typecheck → 0
$ pnpm lint → 0 (All matched files use Prettier code style!)
$ vitest run --project unit --maxWorkers=2 src/modules/sessions src/modules/agents
  Test Files 102 passed | 27 skipped (129) · Tests 1107 passed | 102 skipped (1209)
  (المتخطّاة: الاختبارات الحقيقية بلا COREHUB_HERMES_IMAGE)
$ (web) vitest run tests/context-meter.test.tsx tests/channel* tests/chat* → Test Files 10 passed · Tests 79 passed
$ COREHUB_HERMES_IMAGE=ghcr.io/twuijri/core-hub:1.1.9 (Hermes v0.22.5) vitest run --project unit --maxWorkers=1 \
    src/modules/sessions/channel-sends.real.test.ts
  Test Files 1 passed · Tests 10 passed (10) — بالوضعين in_process وhost: رد الوكيل في محادثة تليجرام الحقيقية
  يحمل `model: 'fake-1'` عبر خطّاف الإضافة، ورسالة المشرف `null`.
```
لم يُجرَّب مؤشر الكاش على هرمز v0.23.6 حقيقي محليًا (لا صورة به هنا)؛ مغطى باختبارات المحوّل والمحرك والواجهة، والصورة
مع v0.23.6 تأتي من #276. لم تُفتح الواجهة في متصفح؛ الاختبارات تعرض المكوّنين بالعربي والإنجليزي.

## المخاطر والرجوع
- الردود قبل هذا التغيير بلا موديل (لم يُسجَّل وقتها). يعمل فقط حين يشغّل الهب بوابة هرمز (الإضافة هناك).
- لو بدأت المحادثة جلسة هرمز جديدة (ضغط/`/new`) فالأدوار تُحفظ باسم الجلسة التي جرت فيها، وهي التي يعرضها الهب.
- تطبيقا iOS وAndroid يتجاهلان الحقول الجديدة؛ إظهارها فيهما خطوة لاحقة.
- الرجوع: إرجاع الطلب. الجدول الجديد يبقى فارغًا ولا يضر نسخة أقدم.

## التسليم والخطوة التالية
CI ثم مراجعة المالك ودمجه، ثم صورة جديدة مع هرمز v0.23.6 (#276). مقترح بعدها: `/undo` في الهب مع إبقاء نسخة
الهب من المحادثة متطابقة، ودراسة بناء الغرف فوق محادثات هرمز الجماعية، وإظهار الموديل في تطبيقي الجوال.
