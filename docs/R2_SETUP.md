# Cloudflare R2 hazırlığı

## Kapak özelliğinin ortam ve bakım ayarları

- Uygulama ayrı ortamlar için ayrı private bucket ve Object Read & Write kimliği kullanır. Netlify Functions kapsamında `R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID` ve `R2_SECRET_ACCESS_KEY` tanımlanır. Cloudflare S3 endpoint’i HTTPS olmalı. Ayrılmış yerel kabulde `local-cover-test` bucket adı ve loopback S3 fixture’ı kullanılır.
- İzinli browser origin’lerini tam adresleriyle CORS’a ekleyin. `AllowedMethods` yalnız `PUT`, `AllowedHeaders` yalnız `Content-Type` ve `If-None-Match` olsun. `Content-Length` tarayıcının gönderdiği imzalı header’dır. Gerçek PO tarayıcısıyla imza ve preflight’ı doğrulayın. [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/)
- Lifecycle kuralında **`monthly-read/raw/`** prefix’ine bir günlük silme uygulayın. Oluşturma/silme sağlayıcı ayarı ayrıca yetkilendirilir. Kalıcı `monthly-read/covers/` nesneleri taslak ve tarihsel revision referansları üzerinden bakıma girer. [R2 lifecycle](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)
- Aylık bakımda `pnpm --filter @local/web covers:cleanup` çalıştırıp aday ve tombstone sayılarını inceleyin. Apply için doğrulanmış işletim kaydından alınan `--db-host`, `--db-name`, `--r2-origin`, `--bucket` argümanlarını `--apply` ile birlikte verin. Komut aktif DB adını ve ayarların hedefle eşleşmesini denetler. Her aday işlem sırasında yeniden kontrol edilir. Başarısız silmeler ve silme sonrasında tamamlanan koşullu yazmalar sonraki bakımda tekrar ele alınır.
- Koddan önce [0003 migration’ı](../apps/web/drizzle/0003_monthly_read_cover.sql) uygulanır. Uyumlu writer deploy edilip Netlify’da Function, Node/Sharp, 10 MB’a yakın Chromium yüklemesi, CORS, private/admin yanıtları, `/_next/image` ve `/.netlify/images` sınırları ile gerçek CDN TTL doğrulanır. Kapak kayıtları başladıktan sonra rollback için kapak uyumlu writer seçilir. A10 kullanım hakkı açıkken sentetik veya yayın izni olan görsellerle test edin.

Uygulamanın public adresinde eski görselin CDN süresi en fazla beş dakika olarak yapılandırılır. Yeni yayın yeni görsel adresini hemen seçer. Daha önce halka açık olmuş görselin dışarı kopyalanması ve sağlayıcının ayrı transform cache’i işletim kabulünde ayrıca değerlendirilir. [Netlify CDN başlıkları](https://docs.netlify.com/build/caching/caching-overview/)

## Kapak cache kontrolü

2 Ocak 2027’de `6231359` ile Netlify staging üzerinde 7,9 MB JPEG yükleme, Sharp ile WebP dönüşümü, özel önizleme, TR/EN yayın ve kapak değiştirme doğrulandı. Aşağıdaki 31 Aralık ve 19 Kasım kayıtları o günkü durumu gösterir. Cache değişikliği ayrı bir deploy’da sınanacak.

2 Ocak 2027. [Edge Function](../netlify/edge-functions/cover-cache.ts) repo kökündeki [varsayılan dizinden](https://docs.netlify.com/build/edge-functions/declarations/) yüklenir. Netlify base dizini repo kökü kalmalı. `pnpm test:unit` handler’ı doğrudan çağırır. Next.js tek başına Netlify routing katmanını çalıştırmaz.

Yeni deploy için staging kabulü şu adımları içerir.

1. Deploy özetinde `cover-cache` kaydını kontrol et. İzinli bir test kapağını temiz `/medya/ayin-kitabi/<ay>/<id>` adresinden iki kere aç. Yanıt WebP olmalı. Aynı edge konumunda ikinci isteğin cache hit olduğunu `Cache-Status` ile kontrol et.
2. Aynı URL’ye iki farklı query ekle. Yönlendirmeyi takip etmeden her birinde boş gövdeli `307`, `no-store` ve query içermeyen aynı path’i doğrula. Takip edildiğinde sıcak cache’ten aynı görsel gelmeli. Function loglarında ve erişilebiliyorsa R2 ölçümünde ek origin okuması olmadığını kontrol et.
3. Hem `/_next/image` hem `/.netlify/images` üzerinden yayımlı ve özel kapak kaynakları için `400`, boş gövde ve `no-store` bekle. Daha önce cache’e alınmış boyutu da kontrol et. Galeri ve Goodies’de gerçek resimler yüklenmeli.
4. Değiştirilen eski kapağın temiz adresi 300 saniye sonra tekrar istendiğinde `404` ve `no-store` dönmeli. Taslakta kalan kapak en baştan kapalı olmalı. Query yönlendirmesi erişim yetkisi vermez.

## 31 Aralık 2026 — staging durumu

Standard sınıfında, genel erişimi kapalı bir staging bucket’ı hazır. Uygulamanın S3 kimliği yalnız bu bucket için **Object Read & Write** yetkisine sahip. Yerel AWS CLI ile yazma, okuma, listeleme ve test nesnesini silme doğrulandı. Uygulama üzerinden gerçek staging kabulü bekliyor. [Cloudflare S3 erişimi](https://developers.cloudflare.com/r2/api/tokens/) · [AWS CLI ile R2](https://developers.cloudflare.com/r2/examples/aws/aws-cli/)

Bütçe uyarısı harcamayı durdurmaz, eşik aşılınca e-posta gönderir. [Budget alerts](https://developers.cloudflare.com/billing/manage/budget-alerts/) · [Harcama sınırları](https://developers.cloudflare.com/billing/manage/spend-management/) · [R2 fiyatlandırması](https://developers.cloudflare.com/r2/pricing/)

Bucket adı, token ve hesap uyarısı ayrıntıları Git dışındaki işletim kaydında tutulur.

## İlk kapsam

19 Kasım 2026. Kullanıcı sıradaki teslim olarak PO’nun Ayın Kitabı editöründen kapak yüklemesini, önizlemesini ve ayrı onayla yayınlamasını kabul etti.

## Hesap ve deneme bucket’ı

1. Kendi Cloudflare hesabınızda **Storage & databases → R2 → Overview** ekranını açın. R2 aboneliği için sağlayıcının checkout akışı gerekir. Bu adımı hesap sahibi tamamlar. [Başlangıç kılavuzu](https://developers.cloudflare.com/r2/get-started/)
2. Ücretlendirmeyi kontrol edin. Standard için aylık ücretsiz hak 10 GB-ay depolama, 1 milyon Class A ve 10 milyon Class B işlemdir. Bu hakları aşan kullanım ücretlendirilir. Önceki ücretsiz başlama tercihi bu koşulla birlikte değerlendirilmelidir. Hesabın ödeme veya abonelik onayı agent tarafından yapılmadı. [R2 fiyatlandırması](https://developers.cloudflare.com/r2/pricing/)
3. Deneme için hazır staging bucket’ını ve **Standard** sınıfını kullanın. [Bucket oluşturma](https://developers.cloudflare.com/r2/buckets/create-buckets/)
4. Taslak kapakların özel kalması için bucket’ın varsayılan private erişimini kullanın. Onaylı planda Next.js yalnız görünür ayın aktif yayınındaki kapağı public olarak sunar. [Bucket erişim davranışı](https://developers.cloudflare.com/r2/buckets/create-buckets/)
5. Bağlantı aşamasında yalnız bu bucket’a kapsamlı **Object Read & Write** erişimi olan R2 S3 API kimliği hazırlanır. Account ID, bucket adı ve uygun S3 endpoint’i gerekir. Access Key ID ve Secret Access Key yalnız Git dışında tutulan ortam ayarlarına girilir. Sohbet veya ekran görüntüsünde paylaşılmaz. [Kimlik doğrulama](https://developers.cloudflare.com/r2/api/tokens/)

## 31 Aralık 2026 — Onaylanan kapak yükleme tasarımı

Kabul edilen iş, mevcut editörde kapak seçme/yükleme, görsel önizleme, taslak kaydetme ve ayrı yayın onayıdır. Mevcut `MonthlyReadCover`, `MonthlyReadBand`, `AdminField`, durum mesajları, yetki ve sürüm kontrolleri yeniden kullanılacak.

Önceki geçici görsel kabulü JPEG/PNG/WebP, dosya başına 10 MB, en çok 20 megapiksel, en çok 1600 piksel gösterim, EXIF temizleme ve oranı korumadır. Mevcut kapaksız kayıtlarla uyumluluk korunmalıdır. Beş zorunlu metin hazırsa kapaksız yayına izin verilecek. Yalnız kapakla taslak kaydedilebilecek.

Uygulama tasarımı dosya içeriğinin doğrulanmasını, yükleme ilerlemesini ve hata halinde tekrar denemeyi, özel önizlemeyi, taslak/yayın snapshot ilişkisini, önbelleği ve geçici dosya temizliğini kapsayacak. Yayındaki A kapağı varken B kapağının taslakta kalması ve ayrı yayınla B’ye geçmesi gerçek tarayıcı testinde doğrulanacak. Dosya ve DB işlemi kısmen başarısız olduğunda mevcut kayıt korunacak.

R2 kısa süreli imzalı PUT adreslerini destekler. Aynı PUT yalnız ham nesne için geçerlidir ve `If-None-Match: *` ile sınırlandırılır. Sunucu optimize edilmiş görseli ayrı immutable anahtara yazar. Chromium ile yerel imzalı PUT doğrulandı. Gerçek R2 ve Netlify kabulü bekliyor. [Yerel uygulama planı](superpowers/plans/2026-12-31-ayin-kitabi-kapak-yukleme.md) · [İmzalı adresler](https://developers.cloudflare.com/r2/api/s3/presigned-urls/) · [CORS](https://developers.cloudflare.com/r2/buckets/cors/)

## 19 Kasım hazırlık kaydı

19 Kasım’da R2 aboneliği, bucket, API kimliği ve gerçek sağlayıcı testi bekleniyordu. Güncel durum yukarıdaki 31 Aralık kaydında. Ürün kodu henüz yazılmadı. Bu tur `brainstorming` ile mevcut kararlar ve kurulum eksikleri okundu, `security-audit` rehberliğiyle dosya ve erişim sınırları çıkarıldı. Sağlayıcı kaynakları 19 Kasım’da kontrol edildi. Gerçek kapakların kullanım hakkı A10 kapsamında açık kalır.
