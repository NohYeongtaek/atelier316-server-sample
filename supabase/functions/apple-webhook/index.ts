// App Store Server Notifications V2 — 환불/취소 시 소장·멤버십을 회수한다.
// Android 쪽(google-webhook)의 iOS 카운터파트. Apple Developer 가입이 막혀 미뤄뒀던
// 부분(google-webhook 주석·backend-design.md §4-3 참고) — 가입이 풀려 이제 구현한다.
//
// 매칭 로직은 google-webhook과 동일하다: REFUND(또는 REVOKE) 알림이면 transactionId로
// users.unlimited_free_download_txn(멤버십) 또는 purchases.iap_transaction_id(작품 결제)
// 중 일치하는 쪽을 지운다. transactionId는 verify-purchase가 애초에 같은 값을
// 저장한다(SK1 트랜잭션 id, 없으면 영수증 해시 — CLAUDE.md "결제" 항목 참고).
//
// Google과 신뢰 축이 다르다 — Pub/Sub OIDC 토큰이 아니라 알림 자체가 JWS로 서명돼
// 있고(x5c 헤더 → Apple 중간 인증서 → 루트), 그 서명 체인 검증 자체가 인증이다.
// 체인 검증(인증서 유효기간·OCSP 폐기 확인·확장 필드까지)을 직접 구현하면 놓치기 쉬운
// 보안 경계라, Apple 공식 라이브러리(@apple/app-store-server-library)를 그대로 쓴다 —
// verify-purchase가 이미 `npm:jose`를 쓰고 있어 이 프로젝트에서 npm: 지정자로 순수 JS
// 패키지를 Deno에 들여오는 패턴이 검증돼 있다.
//
// 필요한 설정 (전부 콘솔 작업, backend-design.md에 단계별 정리):
//   1. App Store Connect에 앱 등록 (번들 ID com.ruach.threeonesix.threeonesix)
//   2. App Store Connect > 앱 정보 > App Store Server 알림 > 프로덕션/샌드박스 URL
//      둘 다에 이 함수 URL 등록 (버전 2). 서버가 보내는 알림이라 별도 구독 설정 불필요
//      (Google처럼 Pub/Sub 토픽·게시자 권한을 따로 만들 필요 없음).
//   3. (프로덕션 검증에 필요, 샌드박스는 없어도 됨) App Store Connect에서 앱의 Apple ID
//      (숫자, 앱 정보 페이지에 표시)를 확인해 `supabase secrets set APPLE_APP_APPLE_ID=...`
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { Buffer } from 'node:buffer';
import {
  SignedDataVerifier,
  Environment,
  NotificationTypeV2,
} from 'npm:@apple/app-store-server-library@3';

const BUNDLE_ID = 'com.ruach.threeonesix.threeonesix';

// Apple 루트 인증서(G3)를 하드코딩하지 않고 Apple 공식 PKI 페이지에서 그때그때 받는다 —
// 바이트를 손으로 옮기다 한 글자라도 틀리면 정상 알림까지 전부 조용히 막히는 쪽이
// (위조 통과보다 훨씬 흔한 실패 모드) 더 위험하다고 판단했다. 콜드스타트당 한 번,
// 인스턴스가 살아있는 동안 재사용(google-webhook의 createRemoteJWKSet과 같은 방식).
let rootCertPromise: Promise<Buffer> | null = null;
function appleRootCert(): Promise<Buffer> {
  rootCertPromise ??= fetch(
    'https://www.apple.com/certificateauthority/AppleRootCA-G3.cer',
  )
    .then((r) => r.arrayBuffer())
    .then((b) => Buffer.from(b));
  return rootCertPromise;
}

const appAppleIdEnv = Deno.env.get('APPLE_APP_APPLE_ID');
const appAppleId = appAppleIdEnv ? Number(appAppleIdEnv) : undefined;

let verifierSandbox: SignedDataVerifier | null = null;
let verifierProduction: SignedDataVerifier | null = null;
async function verifierFor(environment: string): Promise<SignedDataVerifier> {
  const root = await appleRootCert();
  if (environment === Environment.PRODUCTION) {
    verifierProduction ??= new SignedDataVerifier(
      [root],
      true,
      Environment.PRODUCTION,
      BUNDLE_ID,
      appAppleId,
    );
    return verifierProduction;
  }
  verifierSandbox ??= new SignedDataVerifier(
    [root],
    true,
    Environment.SANDBOX,
    BUNDLE_ID,
    appAppleId,
  );
  return verifierSandbox;
}

// 서명 검증 전에 어느 환경(Sandbox/Production)용 검증기를 골라야 할지만 가볍게
// 들여다본다 — JWS를 디코드만 할 뿐 검증은 아니다(라이브러리 내부 verifyJWT도 같은
// 순서: 디코드 → 헤더로 인증서 체인 확인 → 서명 검증). 여기서 잘못 골라도 뒤이은
// verifyAndDecodeNotification이 environment 불일치로 거부하므로 위조 방지엔 영향 없다 —
// 그냥 두 검증기 중 뭘 먼저 시도할지 정하는 것뿐.
function peekEnvironment(signedPayload: string): string | undefined {
  try {
    const payloadB64 = signedPayload.split('.')[1];
    const json = JSON.parse(
      atob(payloadB64.replace(/-/g, '+').replace(/_/g, '/')),
    );
    return json.data?.environment ?? json.summary?.environment;
  } catch {
    return undefined;
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  const body = await req.json().catch(() => null);
  const signedPayload = body?.signedPayload as string | undefined;
  if (!signedPayload) {
    console.log('skip: no signedPayload in body', JSON.stringify(body));
    return Response.json({ ok: true });
  }

  const environment =
    peekEnvironment(signedPayload) === Environment.PRODUCTION
      ? Environment.PRODUCTION
      : Environment.SANDBOX;

  let notification;
  try {
    const verifier = await verifierFor(environment);
    notification = await verifier.verifyAndDecodeNotification(signedPayload);
  } catch (e) {
    // 서명·인증서 체인이 Apple 걸로 검증되지 않으면 통과가 아니라 거부한다 — 여기가
    // 이 함수의 유일한 인증 경계다(verify-purchase가 시크릿 없으면 502로 막는 것과
    // 같은 원칙: 검증 실패를 성공처럼 흘려보내지 않는다).
    console.error('signature verification failed', e);
    return Response.json({ error: 'invalid_signature' }, { status: 401 });
  }

  if (notification.data?.bundleId !== BUNDLE_ID) {
    console.log('skip: bundleId mismatch', notification.data?.bundleId);
    return Response.json({ ok: true }); // 같은 팀의 다른 앱 알림일 수 있다
  }

  // REFUND: 소모성 상품(우리 배경화면·멤버십)이 실제로 환불된 경우.
  // REVOKE: 가족 공유 등으로 접근이 회수된 경우 — 소모성 상품엔 사실상 안 오지만
  // google-webhook의 productType 방어처럼 안전망으로 같이 처리한다.
  if (
    notification.notificationType !== NotificationTypeV2.REFUND &&
    notification.notificationType !== NotificationTypeV2.REVOKE
  ) {
    console.log(
      'skip: not a refund/revoke notification',
      notification.notificationType,
    );
    return Response.json({ ok: true });
  }

  const signedTransactionInfo = notification.data?.signedTransactionInfo;
  if (!signedTransactionInfo) {
    console.log('skip: no signedTransactionInfo in notification');
    return Response.json({ ok: true });
  }

  let transactionId: string | undefined;
  try {
    const verifier = await verifierFor(environment);
    const transaction = await verifier.verifyAndDecodeTransaction(
      signedTransactionInfo,
    );
    transactionId = transaction.transactionId;
  } catch (e) {
    console.error('transaction verification failed', e);
    return Response.json({ error: 'invalid_signature' }, { status: 401 });
  }
  if (!transactionId) {
    console.log('skip: no transactionId in decoded transaction');
    return Response.json({ ok: true });
  }

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );

  // 멤버십(users.unlimited_free_download_txn)과 작품 결제(purchases) 둘 다
  // transactionId를 매칭 키로 쓴다 — 어느 쪽이 맞을지 미리 알 수 없으니 둘 다 시도한다
  // (google-webhook과 동일한 순서·이유).
  const { data: membershipRow, error: membershipSelectError } = await admin
    .from('users')
    .select('id')
    .eq('unlimited_free_download_txn', transactionId)
    .maybeSingle();
  if (membershipSelectError) {
    console.error('membership lookup failed', membershipSelectError);
  }

  if (membershipRow) {
    const { error } = await admin
      .from('users')
      .update({
        unlimited_free_download: false,
        unlimited_free_download_txn: null,
        unlimited_free_download_granted_at: null,
      })
      .eq('id', membershipRow.id);
    if (error) console.error('membership revoke failed', error);
    else
      console.log('revoked: membership', {
        transactionId,
        userId: membershipRow.id,
      });
  } else {
    // products 정산 집계(run_monthly_payout)는 purchases를 직접 SUM하므로,
    // 아직 지급 안 된 기간이면 행을 지우는 것만으로 판매자 정산에서도 자동 제외된다.
    const { data: deleted, error } = await admin
      .from('purchases')
      .delete()
      .eq('iap_transaction_id', transactionId)
      .select('id');
    if (error) console.error('purchase revoke failed', error);
    else if (!deleted || deleted.length === 0) {
      console.log(
        'no matching row for transactionId (already removed, or Android orderId scheme)',
        transactionId,
      );
    } else {
      console.log('revoked: purchase', {
        transactionId,
        purchaseId: deleted[0].id,
      });
    }
  }

  return Response.json({ ok: true });
});
