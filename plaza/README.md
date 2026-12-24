# AceTalk Plaza sunucusu

Plaza odalarının sunucusu. Cloudflare Workers üzerinde çalışır, mesajları kendi veritabanında tutar.
Özel AceTalk sohbetleri buradan geçmez.

## Kurulum (bir kere)

1. https://dash.cloudflare.com adresinde ücretsiz hesap aç.
2. **Workers & Pages** bölümünde yeni bir uygulama oluştur, **Import a repository** seç, GitHub'ı bağla ve `acetalk` reposunu seç.
3. Ayarlar:
   - Project name: `acetalk-plaza`
   - Production branch: Plaza'nın bulunduğu dal (`plaza`, birleştirildikten sonra `main`)
   - Build command: boş
   - Deploy command: `npx wrangler deploy`
   - Root directory (Path): `plaza`
4. Kurulum bitince **Settings > Variables and Secrets** bölümüne `ADMIN_CODE` adında bir **Secret** ekle.
   Uzun ve tahmin edilemez olsun (en az 16 karakter). Bu yönetici kodun, kimseyle paylaşma, repoya da yazma.
5. Sunucunun adresini not et: `https://acetalk-plaza.<hesap-adın>.workers.dev`
6. `index.html` içindeki `PLAZA_URL` satırına bu adresi yaz: `wss://acetalk-plaza.<hesap-adın>.workers.dev/ws`

## Yönetici olmak

Plaza'da katıldığın bir odada mesaj kutusuna `/admin KODUN` yaz. Kod odada görünmez.
Sonra şikayetleri görebilir, mesaj silebilir, birini susturabilir ya da yasaklayabilirsin.

## Neler saklanır

- Kişinin AceTalk adı, görünen adı, açık anahtarı, durumu ve son görülme zamanı
- Odalardaki mesajlar, tepkiler ve şikayetler (oda başına en fazla son 2000 mesaj, en çok 90 gün)

Silinen mesajın metni hemen silinir. Plaza'dan ayrılan kişinin bütün mesajları silinir. IP adresi veritabanına yazılmaz.

## Bilgisayarda denemek

`plaza` klasöründe `.dev.vars` dosyasına `ADMIN_CODE=...` ve `ALLOWED_ORIGINS=http://localhost:8000` yaz, sonra `npx wrangler dev`.
