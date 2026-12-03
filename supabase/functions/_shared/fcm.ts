// FCM(HTTP v1) 발송 공용 — send-push(알림 1건)와 daily-new-artworks(하루 한 번 묶음)가 같이 쓴다(2026.10.06 분리).
import { SignJWT, importPKCS8 } from 'npm:jose@5';

/** 서비스 계정 JWT로 FCM(HTTP v1) 액세스 토큰을 발급받는다. verify-purchase의 Play Developer API
 *  토큰 발급과 완전히 같은 패턴(scope만 다름). */
export async function fcmAccessToken(): Promise<{ token: string; projectId: string }> {
  const raw = Deno.env.get('FIREBASE_SERVICE_ACCOUNT_JSON');
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON not configured');
  const sa = JSON.parse(raw);
  const key = await importPKCS8(sa.private_key, 'RS256');
  const jwt = await new SignJWT({ scope: 'https://www.googleapis.com/auth/firebase.messaging' })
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
    throw new Error(`firebase token exchange failed: ${JSON.stringify(json)}`);
  }
  return { token: json.access_token, projectId: sa.project_id };
}

