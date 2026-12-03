// 유료 구매 기록. 클라이언트는 purchases에 직접 쓸 수 없고 여기를 거쳐야 한다.
//
// 검증:
//   - 호출자 신원을 JWT로 확인 (client가 보낸 user_id를 신뢰하지 않음)
//   - 작품이 실제로 존재하고 published이며 유료인지
//   - 클라이언트가 보낸 가격이 DB의 실제 가격과 일치하는지
//   - 상품 티어 ID가 가격과 맞는지
//   - **영수증을 스토어 서버에 직접 물어 서명을 검증한다** (조작된 클라이언트가
//     임의 transactionId로 무료 획득하는 것을 막는 마지막 방어선)
//   - transaction_id 중복(재사용) 차단
//
// 필요한 시크릿 (`supabase secrets set`으로 설정, 로컬은 supabase/.env.local):
//   APPLE_SHARED_SECRET        App Store Connect > 앱 정보 > 앱 전용 공유 암호
//   GOOGLE_SERVICE_ACCOUNT_JSON Play Console > API 액세스 > 서비스 계정 JSON 키 전체 내용
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { SignJWT, importPKCS8 } from 'npm:jose@5';

// 이 앱은 iOS/Android 양쪽에서 같은 값을 쓴다 (CLAUDE.md 참고).
const IOS_BUNDLE_ID = 'com.ruach.threeonesix.threeonesix';
const ANDROID_PACKAGE_NAME = 'com.ruach.threeonesix.threeonesix';

// 무제한 다운로드 멤버십 — 특정 작품(products 행)에 묶이지 않는 계정 단위 평생 결제라
// 아래 일반 결제 흐름(품목 조회 → 가격 티어 매칭 → purchases insert)과는 분리해서 처리한다.
const MEMBERSHIP_STORE_PRODUCT_ID = 'atelier316.membership.unlimited_free';

type VerifyResult = { ok: true } | { ok: false; reason: string };

/**
 * iOS 영수증 검증 — 레거시 `verifyReceipt` 엔드포인트를 쓴다.
 * StoreKit1을 쓰기 때문에(main.dart의 enableStoreKit1 참고) 클라이언트가 보내는 건
 * JWS 트랜잭션이 아니라 base64 App Store 영수증 전체다. App Store Server API는
 * 이 형식을 받지 않으므로 verifyReceipt가 실제로 맞는 선택이다.
 * Apple이 서명을 직접 검증해서 status로 알려주므로 여기서 인증서 체인을 다시 확인할 필요는 없다.
 */
async function verifyAppleReceipt(
  receiptData: string,
  expectedTransactionId: string,
  expectedStoreProductId: string,
): Promise<VerifyResult> {
  const sharedSecret = Deno.env.get('APPLE_SHARED_SECRET');
  if (!sharedSecret) throw new Error('APPLE_SHARED_SECRET not configured');

  const call = (url: string) =>
    fetch(url, {
      method: 'POST',
      body: JSON.stringify({
        'receipt-data': receiptData,
        password: sharedSecret,
        'exclude-old-transactions': true,
      }),
    }).then((r) => r.json());

  let json = await call('https://buy.itunes.apple.com/verifyReceipt');
  // 21007 = 샌드박스 영수증을 프로덕션 엔드포인트로 보냄 (테스트/심사 계정에서 흔함) → 재시도.
  if (json.status === 21007) {
    json = await call('https://sandbox.itunes.apple.com/verifyReceipt');
  }
  if (json.status !== 0) {
    return { ok: false, reason: `apple_status_${json.status}` };
  }
  if (json.receipt?.bundle_id !== IOS_BUNDLE_ID) {
    return { ok: false, reason: 'bundle_id_mismatch' };
  }
  // 소모성 상품 거래는 latest_receipt_info(구독 전용)가 아니라 receipt.in_app에 들어있다.
  const inApp: Array<{ transaction_id?: string; product_id?: string }> =
    json.receipt?.in_app ?? [];
  const match = inApp.find(
    (t) =>
      t.transaction_id === expectedTransactionId &&
      t.product_id === expectedStoreProductId,
  );
  if (!match) return { ok: false, reason: 'transaction_not_in_receipt' };
  return { ok: true };
}

/** 서비스 계정 JWT로 Play Developer API 액세스 토큰을 발급받는다. */
async function androidAccessToken(): Promise<string> {
  const raw = Deno.env.get('GOOGLE_SERVICE_ACCOUNT_JSON');
  if (!raw) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON not configured');
  const sa = JSON.parse(raw);
  const key = await importPKCS8(sa.private_key, 'RS256');
  const jwt = await new SignJWT({
    scope: 'https://www.googleapis.com/auth/androidpublisher',
  })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(sa.client_email)
    .setAudience('https://oauth2.googleapis.com/token')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(key);

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  const json = await res.json();
  if (!json.access_token) {
    throw new Error(`google token exchange failed: ${JSON.stringify(json)}`);
  }
  return json.access_token as string;
}

/** Android 영수증 검증 — Play Developer API로 purchaseToken을 직접 조회한다. */
async function verifyGooglePurchase(
  purchaseToken: string,
  storeProductId: string,
): Promise<VerifyResult> {
  const accessToken = await androidAccessToken();
  const url =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/` +
    `${ANDROID_PACKAGE_NAME}/purchases/products/${storeProductId}/tokens/${purchaseToken}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    // 상태 코드만으로는 원인을 못 좁힌다(권한 부족/API 미활성/앱별 액세스 누락이
    // 전부 403으로 온다) — 본문을 그대로 로그에 남겨서 실제 사유를 보이게 한다.
    const body = await res.text().catch(() => '');
    console.error('google purchases.get failed', { status: res.status, body });
    return { ok: false, reason: `google_status_${res.status}` };
  }
  const json = await res.json();
  // purchaseState: 0=구매완료, 1=취소, 2=보류
  if (json.purchaseState !== 0) {
    return { ok: false, reason: `purchase_state_${json.purchaseState}` };
  }
  return { ok: true };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return Response.json({ error: 'unauthorized' }, { status: 401 });

  const userClient = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: authHeader } } },
  );
  const { data: { user }, error: authError } = await userClient.auth.getUser();
  if (authError || !user) return Response.json({ error: 'unauthorized' }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const { productId, platform, transactionId, storeProductId, receipt } = body;

  // "0"처럼 고유하지 않은 식별자는 거부한다. 통과시키면 서로 다른 결제가
  // 같은 거래로 취급되어 두 번째부터 소장 처리가 조용히 누락된다.
  if (transactionId === '0' || transactionId === '') {
    return Response.json(
      { error: 'invalid_transaction_id', got: transactionId },
      { status: 400 },
    );
  }

  // 멤버십은 products 행에 묶이지 않으므로 productId가 없다.
  const isMembership = storeProductId === MEMBERSHIP_STORE_PRODUCT_ID;

  if (
    (!isMembership && !productId) || !transactionId || !storeProductId ||
    !receipt || !['ios', 'android'].includes(platform)
  ) {
    // 어떤 값이 빠졌는지 응답에 담는다 — 클라이언트 로그만으로 원인을 알 수 있게.
    return Response.json({
      error: 'bad_request',
      missing: {
        productId: !isMembership && !productId,
        transactionId: !transactionId,
        storeProductId: !storeProductId,
        receipt: !receipt,
        platform: `got:${platform}`,
      },
    }, { status: 400 });
  }

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );

  if (isMembership) {
    try {
      const verification = platform === 'ios'
        ? await verifyAppleReceipt(receipt, transactionId, storeProductId)
        : await verifyGooglePurchase(receipt, storeProductId);
      if (!verification.ok) {
        console.warn('membership receipt verification failed', {
          platform,
          reason: verification.reason,
        });
        return Response.json(
          { error: 'receipt_invalid', reason: verification.reason },
          { status: 400 },
        );
      }
    } catch (e) {
      console.error('membership receipt verification error', e);
      return Response.json({ error: 'verification_unavailable' }, { status: 502 });
    }

    // 같은 영수증이 다른 계정에서 이미 쓰였는지 확인 (users_unlimited_free_download_txn_key
    // 유니크 인덱스가 최종 방어선이지만, 먼저 확인해야 도용 사례를 구분해 응답할 수 있다).
    const { data: existingMember } = await admin
      .from('users')
      .select('id')
      .eq('unlimited_free_download_txn', transactionId)
      .maybeSingle();
    if (existingMember) {
      if (existingMember.id === user.id) {
        return Response.json({ ok: true, alreadyRecorded: true });
      }
      return Response.json({ error: 'transaction_already_used' }, { status: 409 });
    }

    const { error } = await admin
      .from('users')
      .update({
        unlimited_free_download: true,
        unlimited_free_download_txn: transactionId,
        // 환불 분쟁 대응용 — "가입 이후 실제로 다운로드했는지"는 이 시각 이후의
        // purchases/applied 기록 존재 여부로 나중에 대조한다.
        unlimited_free_download_granted_at: new Date().toISOString(),
      })
      .eq('id', user.id);
    if (error) {
      console.error('membership grant failed', error);
      return Response.json({ error: 'update_failed' }, { status: 500 });
    }
    return Response.json({ ok: true });
  }

  const { data: product } = await admin
    .from('products')
    .select('id, price, status')
    .eq('id', productId)
    .maybeSingle();

  if (!product || product.status !== 'published') {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  if (product.price <= 0) {
    // 무료 작품은 claim-free 경로로만 획득 가능
    return Response.json({ error: 'not_paid_product' }, { status: 400 });
  }

  // 결제한 상품 티어가 작품 가격과 일치해야 한다
  // (싼 티어를 결제하고 비싼 작품을 받아가는 것을 막음)
  const expectedStoreId = `atelier316.wallpaper.${product.price}`;
  if (storeProductId !== expectedStoreId) {
    console.warn('tier mismatch', { storeProductId, expectedStoreId });
    return Response.json({ error: 'tier_mismatch' }, { status: 400 });
  }

  // 영수증을 스토어 서버에 직접 물어 서명을 검증한다. 여기를 통과하지 못하면
  // (조작된 클라이언트가 임의 transactionId로 보낸 요청 포함) 소장 처리하지 않는다.
  try {
    const verification = platform === 'ios'
      ? await verifyAppleReceipt(receipt, transactionId, storeProductId)
      : await verifyGooglePurchase(receipt, storeProductId);
    if (!verification.ok) {
      console.warn('receipt verification failed', {
        platform,
        reason: verification.reason,
      });
      return Response.json(
        { error: 'receipt_invalid', reason: verification.reason },
        { status: 400 },
      );
    }
  } catch (e) {
    // 시크릿 미설정이나 스토어 서버 장애 등 — 검증을 건너뛰고 통과시키면 안 되므로 502.
    console.error('receipt verification error', e);
    return Response.json({ error: 'verification_unavailable' }, { status: 502 });
  }

  const { data: existing } = await admin
    .from('purchases')
    .select('id, user_id')
    .eq('iap_transaction_id', transactionId)
    .maybeSingle();

  if (existing) {
    // 같은 사용자가 재시도한 경우는 성공 처리, 다른 사용자면 영수증 도용
    if (existing.user_id === user.id) {
      return Response.json({ ok: true, alreadyRecorded: true });
    }
    return Response.json({ error: 'transaction_already_used' }, { status: 409 });
  }

  const { error } = await admin.from('purchases').insert({
    user_id: user.id,
    product_id: productId,
    price_paid: product.price,
    platform,
    iap_transaction_id: transactionId,
  });
  if (error) {
    console.error('insert failed', error);
    return Response.json({ error: 'insert_failed' }, { status: 500 });
  }

  return Response.json({ ok: true });
});
