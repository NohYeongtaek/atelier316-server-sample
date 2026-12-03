// 움직이는 배경화면(영상) 서버 변환 워커 — claude/움직이는배경화면 MVP 기능정의서 F2.
// Cloud Run에 배포되는 독립 서비스다(Supabase Edge Function이 아님 — ffmpeg 같은 설치형
// 바이너리는 Deno 샌드박스에서 못 돌아서 별도 컨테이너가 필요했다, 2026.09.21 결정).
//
// 흐름: 판매자가 originals 버킷에 원본 영상을 올려두면, 이 서비스가 호출돼(POST /transcode)
// (1) 표준 규격(H.264 mp4)으로 통일 (2) 대표 포스터 프레임 추출 (3) 저해상 피드 미리보기
// 생성 → 세 파일을 다시 Storage에 올리고 product_media 행을 만든다.
//
// 지금은 업로드 에디터(F1, F10)가 아직 없어서 curl로 수동 호출해 파이프라인만 검증한다.
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const execFileAsync = promisify(execFile);

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
// Cloud Run을 --allow-unauthenticated로 배포하는 대신(Supabase 쪽에서 Google ID 토큰을
// 만들어 붙이는 절차가 지금 단계엔 과함), 공유 비밀키로 최소한의 오남용 방지만 건다 —
// ponytail: IAM 인증 연동은 실제 업로드 트리거가 붙을 때 필요해지면 추가.
const WORKER_SECRET = process.env.WORKER_SECRET;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !WORKER_SECRET) {
  throw new Error('SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, WORKER_SECRET 환경변수가 필요합니다');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// 기능정의서 §5 저장 포맷 규격: 15~20Mbps, 무음, 세로 비율. 해상도는 편집기 캔버스와
// 같은 9:16으로 **항상 정확히** 맞춘다(2026.09.26) — 예전엔 원본 비율을 유지해서
// 1080×2304처럼 9:16보다 긴 영상이 그대로 저장됐고, 앱(VideoCover)이 매번 잘라
// 그리다 일부 기기에서 왼쪽이 모자이크처럼 뭉개졌다. 자르기(crop)는 편집기에서 받은 값.
//
// 1080×1920 고정 18Mbps였을 때 "받은 영상 화질이 안 좋다"는 리포트(2026.09.28) — 4K 원본도
// 1080p로 줄고, 말씀 합성에서 한 번 더 고정 비트레이트로 구워 세대 손실이 쌓였다.
// 1440×2560(QHD 폰 화면 폭까지 커버, Android 하드웨어 디코더 안전 범위)으로 올리고
// 비트레이트 대신 화질 기준(CRF)으로 인코딩한다. 작은 원본은 lanczos로 늘린다 — 크기를
// 폭을 고정해야 흐리게 sigma(출력 폭 기준) 계산이 단순하게 유지된다.
//
// 높이는 9:16 고정이 아니다(2026.09.28) — 폰으로 찍은 원본(약 9:19.5)을 편집 캔버스 9:16으로
// 위아래 자른 뒤 기기가 다시 화면 비율로 좌우를 자르니, 받은 배경화면이 원본보다 1.2배쯤
// 확대돼 보였다(실기기 비교 캡처). 편집기에서 고른 9:16 창의 폭은 그대로 두고 위아래를
// 원본이 허락하는 만큼 MAX_TALL(9:20)까지 넓혀 저장한다 — 폰 비율 원본은 통째로 남고, 기기는
// 거의 안 자른다. 피드·편집기는 원래 가운데 9:16을 cover로 잘라 보여서 그대로다(9:16이 아닌
// 영상의 Android 가장자리 번짐은 2026.09.26 `CropCorrectedVideo`로 해결됨). 높이는 H.264
// 매크로블록(16) 배수로 맞춰 디코더 crop 정렬 문제를 피한다.
const OUT_WIDTH = 1440;
const MAX_TALL = 20 / 9;
// CRF 16 + slow ≈ 눈으로 원본과 구분 안 되는 수준. maxrate는 디코더 부담·파일 크기 상한.
const QUALITY_ARGS = [
  '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
  '-preset', 'slow', '-crf', '16', '-maxrate', '40M', '-bufsize', '80M',
];
const PREVIEW_MAX_WIDTH = 720;
const PREVIEW_BITRATE = '2M';

const app = express();
// 기본 100kb는 /transcode(요청 바디가 작음)엔 충분하지만 /compose는 말씀 오버레이
// PNG를 base64로 통째로 받는다(2026.09.23) — 투명 배경이라 보통 수백 KB대지만
// 여유 있게 잡는다.
app.use(express.json({ limit: '20mb' }));

app.post('/transcode', async (req, res) => {
  if (req.get('x-worker-secret') !== WORKER_SECRET) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  const { productId, sourcePath, trimStartMs, trimLengthMs, crop, dim, blurRatio } = req.body ?? {};
  if (!productId || !sourcePath) {
    res.status(400).json({ error: 'productId, sourcePath required' });
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'live-wallpaper-'));
  try {
    const result = await transcode({
      productId, sourcePath, tmpDir,
      trimStartMs: Number.isFinite(trimStartMs) ? Math.max(0, trimStartMs) : 0,
      // 3초 고정이었던 걸 프레임 단위 조절 가능하게 바꾸며 추가(2026.09.23) — 클라이언트가
      // 안 보내면(구버전) 기존과 같은 3초. 서버에서도 한 번 더 범위를 강제해 클라이언트가
      // 뭘 보내든 규격(§5 최대 3초, 너무 짧은 값은 루프 배경화면으로 의미 없음)을 벗어나지
      // 않게 한다.
      trimLengthMs: Number.isFinite(trimLengthMs)
        ? Math.min(3000, Math.max(200, trimLengthMs))
        : 3000,
      crop: validCrop(crop),
      // 어둡게·흐리게(2026.09.28) — 편집기 슬라이더 범위(0~0.7, 캔버스 폭의 몇 %)를
      // 서버에서도 한 번 더 강제한다.
      dim: Number.isFinite(dim) ? Math.min(0.7, Math.max(0, dim)) : 0,
      blurRatio: Number.isFinite(blurRatio) ? Math.min(0.1, Math.max(0, blurRatio)) : 0,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error(`transcode failed for ${productId}:`, err);
    res.status(500).json({ error: String(err?.message ?? err) });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// 말씀 오버레이 합성 — claude/움직이는배경화면 MVP 기능정의서 확장(2026.09.23, 말씀 추가
// 기능). Android `MediaPlayer.setSurface`가 영상 디코딩을 통째로 맡아서
// (`VideoWallpaperService.kt`) 위젯을 실시간으로 겹쳐 그릴 방법이 없어, 구매자가 말씀
// 버전으로 적용할 때마다 이미 표준화된 영상(`{productId}/video.mp4`)에 오버레이를
// 구워 새 파일로 만든다. 오버레이 자체(어떤 언어로, 어떤 폰트로 그릴지)는 클라이언트가
// `wallpaper_render.dart`의 `renderVerseOverlay()`로 이미 다 그려서 투명 PNG로 보낸다 —
// 이 워커는 그 PNG를 영상에 합성하는 ffmpeg 실행만 한다(다국어 텍스트 셰이핑을 서버에
// 새로 구현하지 않아도 된다).
app.post('/compose', async (req, res) => {
  if (req.get('x-worker-secret') !== WORKER_SECRET) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  const { productId, buyerId, overlayPngBase64 } = req.body ?? {};
  if (!productId || !buyerId || !overlayPngBase64) {
    res.status(400).json({ error: 'productId, buyerId, overlayPngBase64 required' });
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'live-compose-'));
  try {
    const result = await compose({ productId, buyerId, overlayPngBase64, tmpDir });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error(`compose failed for ${productId}:`, err);
    res.status(500).json({ error: String(err?.message ?? err) });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

app.get('/', (_req, res) => res.send('atelier316 video worker'));

// 클라이언트 값은 숫자·양수만 받는다 — 아니면 null(가운데 cover 자르기).
function validCrop(crop) {
  if (!crop) return null;
  const { rotation, width, height, dx, dy } = crop;
  const nums = [rotation, width, height, dx, dy];
  if (!nums.every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { rotation, width, height, dx, dy };
}

// 편집기 자르기(`VideoCrop`, 원본 픽셀 기준)를 ffmpeg 필터로: 회전(외접 사각형으로
// 커지고 빈 모서리는 검정 — 편집기 캔버스 배경과 같음) → 창 크기만큼 자르기 →
// 폭 1440(높이는 위 설명대로 최대 9:20까지). 창 중심 = 영상 중심 − (dx, dy). crop은 창이
// 밖으로 나가면 x/y를 알아서 안쪽으로 붙인다. crop이 없으면(구버전 클라이언트) 가운데 cover.
// 회전했으면 위아래를 넓히지 않는다 — 넓힌 자리에 회전으로 생긴 검정 모서리가 드러난다.
function cropFilter(crop) {
  const out = `scale=${OUT_WIDTH}:-16:flags=lanczos,setsar=1`;
  const tall = `'min(ih,ow*${MAX_TALL})'`;
  if (!crop) {
    return `crop='min(iw,ih*9/16)':${tall},${out}`;
  }
  const { rotation: a, width: w, height: h, dx, dy } = crop;
  const rotated = Math.abs(a) > 1e-4;
  const rotate = rotated
    ? `rotate=${a}:ow='rotw(${a})':oh='roth(${a})':c=black,`
    : '';
  const height = rotated ? `'min(ih,${h})'` : tall;
  return `${rotate}crop='min(iw,${w})':${height}:'(iw-ow)/2-(${dx})':'(ih-oh)/2-(${dy})',${out}`;
}

// 편집기 어둡게·흐리게(`upload.dart` `_buildPhoto`)와 같은 순서 — 흐리게 먼저, 그 위에
// 검정 덮개. 폭 1440으로 맞춘 뒤에 걸어서 sigma를 출력 폭 기준으로 환산하면 된다.
// 이 파일(video.mp4)에 구워지므로 포스터·피드 미리보기·말씀 합성(/compose)이 전부 따라온다.
function adjustFilter(dim, blurRatio) {
  const sigma = blurRatio * OUT_WIDTH;
  return (sigma > 0 ? `,gblur=sigma=${sigma.toFixed(2)}` : '')
    + (dim > 0 ? `,drawbox=x=0:y=0:w=iw:h=ih:color=black@${dim.toFixed(3)}:t=fill` : '');
}

async function transcode({ productId, sourcePath, tmpDir, trimStartMs, trimLengthMs, crop, dim, blurRatio }) {
  const sourceExt = path.extname(sourcePath) || '.mp4';
  const inputPath = path.join(tmpDir, `input${sourceExt}`);
  const videoPath = path.join(tmpDir, 'video.mp4');
  const posterPath = path.join(tmpDir, 'poster.jpg');
  const previewPath = path.join(tmpDir, 'preview.mp4');

  const { data: downloaded, error: downloadError } = await supabase.storage
    .from('originals')
    .download(sourcePath);
  if (downloadError) throw downloadError;
  await fs.writeFile(inputPath, Buffer.from(await downloaded.arrayBuffer()));

  // 1) 구간 자르기 + 표준 규격화를 한 번에 — 클라이언트는 미리 자르지 않고 원본
  // 그대로 올린다(트림 시작점/길이만 trimStartMs·trimLengthMs로 알려줌). 어차피 이
  // 단계에서 재인코딩을 하므로 -ss/-t를 여기 얹는 게 클라이언트에 네이티브 트림
  // 코드를 따로 두는 것보다 훨씬 가볍다(2026.09.21 설계 변경 — 기능정의서는 기기에서
  // 자르는 걸 가정했지만, 서버가 어차피 재인코딩하는 이 파이프라인에서는 무의미한
  // 중복이었다). 길이는 처음엔 3초 고정이었지만 에디터가 프레임 단위로 조절할 수 있게
  // 되며(2026.09.23) 가변이 됐다.
  // `-ss`를 `-i` 앞에 두면 입력 디먹싱 전에 빠르게 탐색한다(정확도는 약간 떨어질 수
  // 있으나 키프레임 탐색 오차 수준이라 3초 루프 배경화면엔 문제없다).
  const trimArgs = trimStartMs > 0 ? ['-ss', String(trimStartMs / 1000)] : [];
  await execFileAsync('ffmpeg', [
    '-y', ...trimArgs, '-i', inputPath,
    '-t', String(trimLengthMs / 1000),
    '-vf', cropFilter(crop) + adjustFilter(dim, blurRatio),
    ...QUALITY_ARGS,
    '-movflags', '+faststart',
    '-an',
    videoPath,
  ]);

  const { width, height, durationMs } = await probe(videoPath);

  // 2) 대표 포스터 — 판매자가 직접 고르는 UI(F10)가 아직 없어 중간 프레임으로 대체.
  await execFileAsync('ffmpeg', [
    '-y', '-ss', String(durationMs / 2 / 1000), '-i', videoPath,
    '-vframes', '1', '-q:v', '3',
    posterPath,
  ]);

  // 3) 피드 미리보기 — 저해상·저비트레이트, 반복 재생용.
  await execFileAsync('ffmpeg', [
    '-y', '-i', videoPath,
    '-vf', `scale='min(${PREVIEW_MAX_WIDTH},iw)':-2`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-b:v', PREVIEW_BITRATE, '-maxrate', PREVIEW_BITRATE, '-bufsize', PREVIEW_BITRATE,
    '-movflags', '+faststart',
    '-an',
    previewPath,
  ]);

  const originalUpload = await uploadAndRecord({
    productId, kind: 'original', bucket: 'originals',
    destPath: `${productId}/video.mp4`, filePath: videoPath,
    contentType: 'video/mp4', width, height, durationMs,
  });
  const posterUpload = await uploadAndRecord({
    productId, kind: 'poster', bucket: 'previews',
    destPath: `${productId}/poster.jpg`, filePath: posterPath,
    contentType: 'image/jpeg', width, height, durationMs: null,
  });
  const previewProbe = await probe(previewPath);
  const previewUpload = await uploadAndRecord({
    productId, kind: 'feed_preview', bucket: 'previews',
    destPath: `${productId}/feed-preview.mp4`, filePath: previewPath,
    contentType: 'video/mp4', width: previewProbe.width, height: previewProbe.height,
    durationMs: previewProbe.durationMs,
  });

  // 스토어 구버전 호환용 — 구버전 클라이언트는 상품 타입을 모르고 모든 상품에 대해
  // previews/{id}/verse-preview.jpg·plain-preview.jpg가 있다고 가정해 무조건 그 경로로
  // URL을 만든다. 파일이 없으면 깨진 이미지로 보이는 수준이라 치명적이진 않지만,
  // "업데이트하면 볼 수 있어요" 안내가 박힌 고정 이미지를 미리 채워두면 최소한 자연스러운
  // 업데이트 유도가 된다(2026.09.23 결정 — verse_ref/verse_text도 같은 이유로 Dart
  // 업로드 리포지토리에서 채운다). 매번 같은 정적 파일이라 ffmpeg로 새로 만들 필요 없이
  // 워커 이미지에 번들된 파일을 그대로 두 경로에 복사 업로드한다.
  const legacyPreviewBytes = await fs.readFile(path.join(__dirname, 'legacy-preview.jpg'));
  await Promise.all(
    ['verse-preview.jpg', 'plain-preview.jpg'].map((name) =>
      supabase.storage
        .from('previews')
        .upload(`${productId}/${name}`, legacyPreviewBytes, {
          contentType: 'image/jpeg',
          upsert: true,
        })
        .then(({ error }) => {
          if (error) throw error;
        })),
  );

  return { original: originalUpload, poster: posterUpload, feedPreview: previewUpload };
}

async function compose({ productId, buyerId, overlayPngBase64, tmpDir }) {
  const videoPath = path.join(tmpDir, 'video.mp4');
  const overlayPath = path.join(tmpDir, 'overlay.png');
  const outPath = path.join(tmpDir, 'out.mp4');

  const { data: downloaded, error: downloadError } = await supabase.storage
    .from('originals')
    .download(`${productId}/video.mp4`);
  if (downloadError) throw downloadError;
  await fs.writeFile(videoPath, Buffer.from(await downloaded.arrayBuffer()));
  await fs.writeFile(overlayPath, Buffer.from(overlayPngBase64, 'base64'));

  // 오버레이는 클라이언트 에디터 캔버스(9:16) 기준 고정 해상도로 그려져 온다 — 실제
  // 영상이 정확히 9:16이 아닐 수 있어(§5 규격은 "최대" 크기만 강제, 원본 비율 유지)
  // `scale2ref`로 오버레이를 영상([0:v])의 실제 크기에 맞춰 늘린다. 소스 비율이 9:16과
  // 많이 다르면 글자가 살짝 눌리거나 늘어질 수 있다 — ponytail: 실사용에서 눈에 띄면
  // 레터박싱(빈 여백)으로 바꿀 것, 지금은 대부분 세로 영상이 9:16에 가까워 생략.
  await execFileAsync('ffmpeg', [
    '-y', '-i', videoPath, '-i', overlayPath,
    '-filter_complex', '[1:v][0:v]scale2ref[ovl][base];[base][ovl]overlay=0:0',
    ...QUALITY_ARGS,
    '-movflags', '+faststart',
    '-an',
    outPath,
  ]);

  // 구매자별 경로에 저장한다 — 원본(`video.mp4`)을 덮어쓰지 않아 배경만 버전은 항상
  // 그대로 남고, 같은 구매자가 다시 적용하면(언어 재적용 등) upsert로 값싸게 갱신된다.
  // 새 storage 정책은 필요 없다 — "originals purchaser read"가 이미 이 상품 폴더
  // 전체를 구매자에게 열어준다(경로 전체가 아니라 productId 접두어만 본다).
  const destPath = `${productId}/applied-${buyerId}.mp4`;
  const bytes = await fs.readFile(outPath);
  const { error: uploadError } = await supabase.storage
    .from('originals')
    .upload(destPath, bytes, { contentType: 'video/mp4', upsert: true });
  if (uploadError) throw uploadError;

  return { path: destPath };
}

async function probe(filePath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height:format=duration',
    '-of', 'json',
    filePath,
  ]);
  const parsed = JSON.parse(stdout);
  const stream = parsed.streams?.[0] ?? {};
  const durationSec = Number(parsed.format?.duration ?? 0);
  return {
    width: stream.width ?? null,
    height: stream.height ?? null,
    durationMs: Math.round(durationSec * 1000),
  };
}

async function uploadAndRecord({ productId, kind, bucket, destPath, filePath, contentType, width, height, durationMs }) {
  const bytes = await fs.readFile(filePath);
  const { error: uploadError } = await supabase.storage
    .from(bucket)
    .upload(destPath, bytes, { contentType, upsert: true });
  if (uploadError) throw uploadError;

  const { error: insertError } = await supabase.from('product_media').insert({
    product_id: productId,
    kind,
    url: destPath,
    width,
    height,
    duration_ms: durationMs,
    size_bytes: bytes.byteLength,
  });
  if (insertError) throw insertError;

  return { path: destPath, sizeBytes: bytes.byteLength, width, height, durationMs };
}

const port = process.env.PORT || 8080;
app.listen(port, () => console.log(`video worker listening on ${port}`));
