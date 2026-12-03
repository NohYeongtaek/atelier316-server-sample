// 주 2회(현지 월·목) 15:33에 지난 발송 이후(월요일은 4일치, 목요일은 3일치) 새로 게시된 작품 수를
// 푸시로 알린다(2026.10.06 매일로 시작, 2026.10.23 주 2회로 줄임). 15분마다
// 크론(daily-new-artworks)이 부르고, 그때 현지 시간이 15:33인 시차 묶음만 처리한다.
//
// 알림함에는 남기지 않는다(notifications 행 없이 FCM만) — 매일 쌓이면 알림함이 이걸로 뒤덮인다.
// 문구는 관리자가 정한 고정 문장이라 Gemini 번역 대신 16개 언어 문구표로 보낸다.
// 인증하지 않는다(크론 호출) — 대신 daily_digest_runs로 (현지 날짜, 시차)당 한 번만 보낸다.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { fcmAccessToken } from '../_shared/fcm.ts';

const TARGET_MINUTE = 15 * 60 + 33; // 현지 15:33
const DEFAULT_OFFSET = 540; // 시차를 아직 안 보낸 사용자는 KST로 본다

// users.app_lang 값 → 문구. 값이 없는 언어는 en.
const TEXT: Record<string, (n: number) => string> = {
  '한국어': (n) => `최근 새롭게 등록된 작품이 ${n}건 있습니다. 확인해보세요🤵🏻‍♂️`,
  'English': (n) => `${n} new artwork${n === 1 ? ' was' : 's were'} posted recently. Take a look🤵🏻‍♂️`,
  '日本語': (n) => `最近新しく登録された作品が${n}件あります。チェックしてみてください🤵🏻‍♂️`,
  '中文(简体)': (n) => `最近新上架了${n}件作品，快来看看吧🤵🏻‍♂️`,
  '中文(繁體)': (n) => `最近新上架了${n}件作品，快來看看吧🤵🏻‍♂️`,
  'Español': (n) => `Recientemente se publicaron ${n} obra${n === 1 ? '' : 's'} nueva${n === 1 ? '' : 's'}. ¡Échales un vistazo!🤵🏻‍♂️`,
  'Français': (n) => `${n} nouvelle${n === 1 ? '' : 's'} œuvre${n === 1 ? '' : 's'} publiée${n === 1 ? '' : 's'} récemment. Jetez-y un œil🤵🏻‍♂️`,
  'Deutsch': (n) => `Kürzlich ${n === 1 ? 'wurde 1 neues Werk' : `wurden ${n} neue Werke`} veröffentlicht. Schau mal rein🤵🏻‍♂️`,
  'Português': (n) => `Recentemente ${n === 1 ? 'foi publicada 1 nova obra' : `foram publicadas ${n} novas obras`}. Dê uma olhada🤵🏻‍♂️`,
  'Italiano': (n) => `Di recente ${n === 1 ? 'è stata pubblicata 1 nuova opera' : `sono state pubblicate ${n} nuove opere`}. Dai un'occhiata🤵🏻‍♂️`,
  'Русский': (n) => `Новых работ за последнее время: ${n}. Загляните🤵🏻‍♂️`,
  'العربية': (n) => `أعمال جديدة نُشرت مؤخرًا: ${n}. ألقِ نظرة🤵🏻‍♂️`,
  'עברית': (n) => `יצירות חדשות שפורסמו לאחרונה: ${n}. כדאי להציץ🤵🏻‍♂️`,
  'हिन्दी': (n) => `हाल ही में ${n} नई कृतियाँ प्रकाशित हुईं। एक नज़र डालें🤵🏻‍♂️`,
  'Bahasa Indonesia': (n) => `Belakangan ini ada ${n} karya baru. Yuk, lihat🤵🏻‍♂️`,
  'Tiếng Việt': (n) => `Gần đây có ${n} tác phẩm mới được đăng. Xem ngay nhé🤵🏻‍♂️`,
};

const APP_NAME = '아틀리에316';

Deno.serve(async (req) => {
  const { dryRun = false, at } = await req.json().catch(() => ({}));
  // `at`(시각 덮어쓰기)은 dryRun에서만 받는다 — 실제 발송에 쓰게 하면 지난 날짜로 계속 보낼 수 있다.
  const now = dryRun && at ? new Date(at) : new Date();
  // 직전 슬롯(3·18·33·48분). 실제 발송은 슬롯 후 5분 안에 불렸을 때만 — 처음엔 가장 가까운
  // 슬롯으로 반올림했더니, 슬롯 4분 뒤 수동 호출이 그대로 실제 발송이 됐다(2026.10.06 사고).
  const utcMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const slot = Math.floor((utcMin - 3) / 15) * 15 + 3;
  if (!dryRun && utcMin - slot > 5) {
    return Response.json({ ok: true, skipped: 'not_slot_time' });
  }

  // 지금 현지 15:33인 시차 — UTC−12:00~+14:00 범위 안에서 많으면 둘.
  const offsets: number[] = [];
  for (const k of [-1, 0, 1]) {
    const o = TARGET_MINUTE - slot + k * 1440;
    if (o >= -720 && o <= 840) offsets.push(o);
  }

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );
  const slotStart = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, slot,
  ));

  const results = [];
  for (const offset of offsets) {
    const localDate = new Date(slotStart.getTime() + offset * 60_000).toISOString().slice(0, 10);
    // 주 2회(현지 월·목)만 보낸다(2026.10.23 — 매일은 너무 잦았다). 월요일은 지난 목요일부터
    // 4일치, 목요일은 월요일부터 3일치 — 빈틈·겹침 없이 이어진다.
    const weekday = new Date(localDate).getUTCDay();
    const days = weekday === 1 ? 4 : weekday === 4 ? 3 : 0;
    if (!days) {
      results.push({ offset, localDate, skipped: 'not_send_day' });
      continue;
    }
    const windowStart = new Date(slotStart.getTime() - days * 24 * 60 * 60_000);
    const countSince = async (excludeKorean: boolean) => {
      let c = admin.from('products')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'published')
        .gte('created_at', windowStart.toISOString())
        .lt('created_at', slotStart.toISOString());
      if (excludeKorean) c = c.neq('lang', '한국어');
      return (await c).count ?? 0;
    };
    const artworks = await countSince(false);
    // 외국어 사용자는 한국어가 아닌 언어로 올라온 작품만 센다 — 열어봐도 한국 작가 작품뿐이면
    // 알림이 오히려 이탈을 부른다. 0이면 그 사람에겐 안 보낸다.
    const foreignArtworks = artworks ? await countSince(true) : 0;

    let q = admin.from('users')
      .select('id, fcm_token, app_lang')
      .not('fcm_token', 'is', null)
      .eq('notify_new_post', true); // "새 작품 알림"을 끈 사람은 뺀다
    // 시차를 아직 안 보낸 사용자는 KST로 본다 — 단 한국어 사용자만. 외국어 사용자를 KST로
    // 보면 현지 새벽에 도착한다(10.06 이전 가입자 대부분이 시차 미저장).
    q = offset === DEFAULT_OFFSET
      ? q.or(`utc_offset_minutes.eq.${offset},and(utc_offset_minutes.is.null,app_lang.eq.한국어)`)
      : q.eq('utc_offset_minutes', offset);
    const { data: allUsers } = await q;
    const countFor = (lang: string) => (lang === '한국어' ? artworks : foreignArtworks);
    const users = allUsers?.filter((u) => countFor(u.app_lang) > 0);

    if (dryRun) {
      results.push({ offset, localDate, artworks, foreignArtworks, recipients: users?.length ?? 0, sample: TEXT['한국어'](artworks) });
      continue;
    }

    // (현지 날짜, 시차)당 한 번 — 먼저 기록을 넣은 호출만 보낸다.
    const { data: claimed } = await admin.from('daily_digest_runs')
      .upsert({ local_date: localDate, utc_offset_minutes: offset, artworks },
        { onConflict: 'local_date,utc_offset_minutes', ignoreDuplicates: true })
      .select('local_date');
    if (!claimed?.length) {
      results.push({ offset, localDate, skipped: 'already_ran' });
      continue;
    }
    if (artworks === 0 || !users?.length) {
      results.push({ offset, localDate, artworks, sent: 0 });
      continue;
    }

    const { token: accessToken, projectId } = await fcmAccessToken();
    let sent = 0;
    // 한 번에 20명씩 — FCM v1은 토큰 하나당 요청 하나다.
    for (let i = 0; i < users.length; i += 20) {
      await Promise.all(users.slice(i, i + 20).map(async (u) => {
        const body = (TEXT[u.app_lang] ?? TEXT['English'])(countFor(u.app_lang));
        const res = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: {
              token: u.fcm_token,
              notification: { title: APP_NAME, body },
              data: { type: 'daily_new_artworks' },
            },
          }),
        });
        if (res.ok) {
          sent++;
          return;
        }
        const errText = await res.text();
        // send-push와 같은 규칙 — 더 이상 유효하지 않은 토큰은 지운다.
        if (res.status === 404 || errText.includes('UNREGISTERED')) {
          await admin.from('users').update({ fcm_token: null }).eq('id', u.id);
        }
        console.warn('daily push failed', res.status, errText.slice(0, 200));
      }));
    }
    await admin.from('daily_digest_runs').update({ sent })
      .eq('local_date', localDate).eq('utc_offset_minutes', offset);
    results.push({ offset, localDate, artworks, sent });
  }

  return Response.json({ ok: true, slotUtc: slotStart.toISOString(), results });
});
