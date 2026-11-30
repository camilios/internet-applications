# مقابلة المتطلب الخامس: ثلاث نسخ، توقف تحت الضغط، وثلاثة عمّال

هذا السيناريو يستخدم مشروع Docker المعزول `ecommerce-req5`. لا تغيّر حاويات المتطلب الرابع. افتح نافذة WSL من المشروع في العرض؛ على Windows مع Docker Desktop يمكنك تنفيذ أوامر Docker نفسها من PowerShell وتشغيل أمر Node نفسه.

**إذا كانت البيئة مجهزة وشغالة:** نفّذ `node ops/req5/interview.ts` في الطرفية الأولى وجهّز طرفية ثانية للتحكم بالنسخ كما في الخطوة ٢، ثم افتح [صندوق المقابلة](http://127.0.0.1:8025). التقرير الناتج هو `docs/req5-interview-evidence.json`. الاختبار القديم `verify.ts` يختبر التوقف **بعد** دفعة منفصلة ويستعمل بريداً وهمياً؛ ليس هو إثبات السيناريو الجديد. لا تستعمله أثناء تشغيل عمال SMTP بهذا الإعداد.

للعرض اليدوي اختر عدد النسخ قبل الجولة باستخدام `node ops/req5/interview.ts --stop-count 1` أو غيّر الرقم إلى `2` أو `3`. الخطوات أدناه تشرح الوضع الافتراضي لنسخة واحدة. عند إيقاف نسختين يتوقع الاختبار ردوداً ناجحة من النسخة الباقية. وعند إيقاف الثلاث يتوقع أخطاء البوابة ثم يتحقق من عودة الخدمة بعد التشغيل اليدوي. [أوامر كل سيناريو وكيفية قراءة سجل نسخة واحدة](req6-demo-commands-ar.html#req5)

## التجهيز من الصفر قبل المقابلة

يحتاج جهاز زميلك إلى Docker مع Compose، وNode.js 24.2 أو أحدث، وملف البيئة وملفات أسرار MySQL كما في [دليل إعداد جهاز آخر](after-pull-setup.md). لا تحتاجون Resend أو تشغيل الواجهة لعرض هذا السيناريو. من جذر المشروع نفّذ أوامر البناء والتشغيل أدناه، وعدّل مسار المشروع في السطر الأول ليناسب الجهاز.

شغّل الاختبارات من جذر المشروع باستخدام Node.js 24.2 أو أحدث. إذا كان Node.js مثبتاً على Windows فقط، نفّذ أسطر الاختبار التي تبدأ بـ `node` من PowerShell بعد تشغيل الحاويات.

```bash
cd /mnt/e/Projects/internet-applications
docker compose -f docker-compose.req5.yml -f docker-compose.req5-interview.yml build migrate inventory-service
docker compose -f docker-compose.req5.yml -f docker-compose.req5-interview.yml up -d --no-build --wait
docker compose -f docker-compose.req5.yml -f docker-compose.req5-interview.yml ps -a
node ops/req5/interview.ts
```

إذا كانت حاويات المقابلة **موجودة** من تحضير سابق، يمكن تشغيلها كما هي دون إعادة بنائها أو تبديل صور وقاعدة بيانات الوسيط:

```bash
docker compose -f docker-compose.req5.yml -f docker-compose.req5-interview.yml start mysql inventory-mysql redis rabbitmq inventory-service api gateway reverb broadcast-worker scheduler outbox-publisher mailpit email-worker
docker compose -f docker-compose.req5.yml -f docker-compose.req5-interview.yml ps -a
```

انتظر حتى تصبح نسخ API سليمة، واترك نافذة WSL مفتوحة. يجب أن تكون النسخ والعمال الثلاثة شغالة قبل بدء الاختبار. التقرير يتغير فقط عند النجاح؛ تأكد من تاريخ التشغيل ومعرّفه عند عرض النتيجة. كل تشغيل يضيف بيانات تجريبية جديدة، ولا يمسح الاختبارات السابقة.

## ١. رؤية التوزيع أمام الدكتور

في Postman أرسل عدة مرات `GET http://127.0.0.1:8015/up`، وانظر إلى `X-Req5-Upstream` في **Response Headers**. أو من WSL:

```bash
for i in $(seq 1 9); do curl -sS -o /dev/null -w 'HTTP %{http_code} ' -D - http://127.0.0.1:8015/up | grep -Ei '^(X-Req5-Upstream:|HTTP 200)'; done
docker inspect -f '{{.Name}} {{(index .NetworkSettings.Networks "ecommerce-req5_edge").IPAddress}}' ecommerce-req5-api-1 ecommerce-req5-api-2 ecommerce-req5-api-3
```

**ما تقوله:** «نسخ Laravel متماثلة، ومثال العرض طلب قراءة قصير يمكن لأي نسخة تنفيذه؛ لا توجد فائدة من تثبيت كل زبون على حاوية. الموزّع يتناوب بين النسخ بأوزان متساوية، فيما تبقى بيانات الزبون ومفاتيح الدخول مشتركة. هذا يوازن عدد الطلبات لا زمن تنفيذها؛ لو كانت الطلبات طويلة ومتفاوتة الكلفة لقارنت ذلك عملياً باستراتيجية أقل عدد اتصالات. الترويسة تبين آخر عنوان أجاب حتى لو حاول Nginx عنواناً آخر أولاً».

## ٢. إيقاف أي نسخة وإعادتها بالاسم

إذا كانت البوابة شغّالة وقت تحديث ملف `ops/req5/nginx.conf`، حمّل إعدادها الجديد من الطرفية التي تشغّل Docker. نفّذ الأمر الثاني بعد نجاح الأول.

```bash
docker exec ecommerce-req5-gateway-1 nginx -t
docker exec ecommerce-req5-gateway-1 nginx -s reload
```

أثناء إيقاف نسخة قد تتغيّر قائمة عناوين Docker بينما يحاول Nginx الاتصال. إذا أعادت البوابة داخلياً `502` تطلب عناوين الخدمة مجدداً لطلبات `GET` و`HEAD` وتتابع طلب القراءة نفسه. طلبات تعديل البيانات تحتفظ باستجابة الخطأ. وقد تعرض ترويسة `X-Req5-Upstream` عدة محاولات يفصل بينها فاصلة أو ` : `، ويبيّن آخر عنوان أي نسخة استجابت.

كل زوج من الأوامر مستقل. أثناء الإيقاف كرر طلب Postman على **العنوان نفسه**. أعد كل نسخة وانتظر مشاركتها قبل تجربة التالية؛ لا توقف الثلاث دفعة واحدة.

```bash
docker stop ecommerce-req5-api-1
docker start ecommerce-req5-api-1
```
```bash
docker stop ecommerce-req5-api-2
docker start ecommerce-req5-api-2
```
```bash
docker stop ecommerce-req5-api-3
docker start ecommerce-req5-api-3
```

للعرض اليدوي استخدم طرفيتين واترك النسخ الثلاث شغالة في البداية.

1. في PowerShell من جذر المشروع شغّل `node ops/req5/interview.ts`. يرسل الاختبار ١٠٠ طلب ويعرض لكل رد حالة HTTP وترويسة `X-Req5-Upstream` كما أعادها Nginx واسم الحاوية المطابق لآخر عنوان فيها.
2. عند ظهور `STOP NOW` في الطرفية الأولى، نفّذ في نافذة PowerShell الثانية `wsl -d Ubuntu -- docker stop ecommerce-req5-api-2`. يمكنك اختيار النسخة ١ أو ٣. يستمر إرسال الطلبات أثناء تبديل النوافذ. افعل ذلك عند الإشارة حتى يرصد Docker توقف النسخة بحلول الطلب ٤٤٠.
3. راقب أسطر `[down]` بعد تأكيد Docker. يجب أن ترى اسمي النسختين الباقيتين فقط. يكمل الاختبار ٥٠٠ طلب ثم يتحقق من ست قراءات لقائمة التصنيفات عبر النسختين. حقل `load.stop_target` يسجّل اسم النسخة التي أوقفتها.
4. انتظر ظهور `START NOW`، ثم نفّذ `wsl -d Ubuntu -- docker start ecommerce-req5-api-2` للنسخة نفسها. ينتظر الاختبار عودتها إلى التوزيع ثم يجري تجربة الطلبات والبريد. إذا قطعت التجربة أثناء التوقف، شغّل النسخة التي أوقفتها بهذا الأمر.

داخل Ubuntu أو عند استخدام Docker Desktop من PowerShell، تبدأ أوامر التحكم مباشرةً بـ `docker`. يعرض حقل `load.replicas` أعداد الردود لكل نسخة قبل إشارة الإيقاف، وأثناء انتظار التأكيد، وبعده. الحد المقبول خطآن من أصل ٥٠٠.

## ٣. إثبات وصول رسائل البريد الفعلية مرة واحدة في هذه التجربة

الاختبار يجهز زبوناً ومنتجاً تجريبيين، ثم يشتري فعلياً من `POST /api/orders` عبر Nginx بمفاتيح شراء مستقلة. ينشر التطبيق الأحداث إلى RabbitMQ، وتقرأ الحاويات الثلاث من طابور `orders.email` نفسه. يستخدم العمال SMTP إلى **Mailpit**: صندوق مستقل محلي يمكن فتحه على `127.0.0.1:8025`، لا سجل وهمي داخل Laravel ولا بريد خارجي لزبائن حقيقيين. لا حاجة لمفتاح Resend. لا تخلط انتظار SMTP محلي مع إثبات وصول إلى Gmail.

```bash
docker compose -f docker-compose.req5.yml -f docker-compose.req5-interview.yml logs --since=5m email-worker | grep 'Order email processed'
```

افتح الصندوق وصفّه بعنوان `test_recipient` الوارد في التقرير. لكل طلب سطر في التقرير يحوي رقمه ومعرّف الحدث واسم العامل وعدد الرسائل المستلمة. الاسم في السجل يثبت المشاركة؛ **الصندوق** يثبت الاستلام. لا نعدّ الرسائل حسب Message-ID وحده حتى لا يخفي ذلك تكراراً. في النهاية يعاد نشر حدث سبق تسجيل تسليمه؛ ننتظر معالجته مرة ثانية ونفحص أن العدد في الصندوق لم يزد. هذا دليل على هذه الطلبات وعلى هذه الإعادة، وليس ضماناً رياضياً عند كل انهيار ممكن بين قبول SMTP وتثبيت معاملة MySQL.

للمراجعة: [إعداد Nginx](../ops/req5/nginx.conf)، [إعداد عمال SMTP والصندوق](../docker-compose.req5-interview.yml)، [الاختبار](../ops/req5/interview.ts).
