/**
 * Окно камеры одного принтера.
 *
 * Klipper: список камер отдаёт Moonraker, картинку читаем сами — и видеопоток (MJPEG),
 * и отдельные снимки. Так видно, что поток замер, и можно подключиться заново.
 * Bambu Lab: кадры присылает главный процесс.
 */

const LIST_TIMEOUT = 5000;
const FRAME_TIMEOUT = 10000;
const SNAPSHOT_INTERVAL = 1000;
const RETRY_INTERVAL = 5000;
const MAX_FRAME_SIZE = 10 * 1024 * 1024;

const view = document.querySelector('main');
const canvas = document.getElementById('cameraImage');
const select = document.getElementById('cameraSelect');

let printer;
let selectedCamera; // имя камеры, если у принтера их несколько
let session; // прерывает подключение, когда окно свёрнуто или принтер изменился
let messageKey = '';

/** Сообщение поверх картинки; пустое — картинка идёт. */
function showMessage(key) {
  messageKey = key;
  view.classList.toggle('no-signal', Boolean(key));
  document.getElementById('cameraMessage').textContent = key && t(key);
}

function updateTexts() {
  document.title = t('camera_window_title', { name: printer.name });
  showMessage(messageKey);
}

function wait(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Рисует кадр с поворотом и отражением из настроек камеры. */
async function drawFrame(blob, camera, signal) {
  const image = await createImageBitmap(blob);
  if (!signal.aborted) {
    const rotation = Number(camera.rotation) || 0;
    const sideways = rotation % 180 !== 0;
    const width = sideways ? image.height : image.width;
    const height = sideways ? image.width : image.height;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const context = canvas.getContext('2d');
    context.setTransform(1, 0, 0, 1, width / 2, height / 2);
    context.scale(camera.flip_horizontal ? -1 : 1, camera.flip_vertical ? -1 : 1);
    context.rotate((rotation * Math.PI) / 180);
    context.drawImage(image, -image.width / 2, -image.height / 2);
    showMessage('');
  }
  image.close();
}

/** Место пары байтов 0xFF, second; -1 — её нет. */
function findMarker(data, second, from) {
  let index = data.indexOf(0xff, from);
  while (index >= 0 && data[index + 1] !== second) index = data.indexOf(0xff, index + 1);
  return index;
}

/** Последний полный кадр JPEG в данных и остаток после него. */
function takeLastFrame(data) {
  let frame = null;
  let rest = data;
  for (;;) {
    const start = findMarker(rest, 0xd8, 0);
    const end = start < 0 ? -1 : findMarker(rest, 0xd9, start + 2);
    if (end < 0) return { frame, rest };
    frame = rest.subarray(start, end + 2);
    rest = rest.subarray(end + 2);
  }
}

/** Показывает всё, что приходит с адреса: один снимок или поток. Возвращает число кадров. */
async function showFrames(url, camera, signal) {
  const request = new AbortController();
  const stop = () => request.abort();
  signal.addEventListener('abort', stop);
  let timer = setTimeout(stop, FRAME_TIMEOUT);
  let frames = 0;
  try {
    const response = await fetch(url, { cache: 'no-store', signal: request.signal });
    if (!response.ok) return 0;
    const reader = response.body.getReader();
    let data = new Uint8Array(0);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return frames;
      const joined = new Uint8Array(data.length + value.length);
      joined.set(data);
      joined.set(value, data.length);
      const { frame, rest } = takeLastFrame(joined);
      data = rest;
      if (frame) {
        await drawFrame(new Blob([frame], { type: 'image/jpeg' }), camera, signal);
        frames++;
        clearTimeout(timer);
        timer = setTimeout(stop, FRAME_TIMEOUT);
      } else if (data.length > MAX_FRAME_SIZE) {
        return frames;
      }
    }
  } catch (error) {
    console.log(`[CAMERA] ${url}: ${error.message}`);
    return frames;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    stop();
  }
}

/** Адреса картинки: сначала из настроек камеры, без них — обычные для Klipper. */
function getCameraUrls(camera, webPort) {
  // Без service — старые записи, в них mjpg-streamer. WebRTC и HLS показываем снимками
  const isMjpeg = !camera.service || camera.service.includes('mjpeg');
  const addresses = camera.name
    ? [isMjpeg && camera.stream_url, camera.snapshot_url]
    : ['/webcam/?action=stream', `http://${printer.ip}:8080/?action=stream`];
  const urls = [];
  for (const address of addresses) {
    if (!address) continue;
    try {
      const url = new URL(address, `http://${printer.ip}:${webPort}/`);
      // Адрес записан с точки зрения самого принтера
      if (['localhost', '127.0.0.1'].includes(url.hostname)) url.hostname = printer.ip;
      if (/^https?:$/.test(url.protocol)) urls.push(url.href);
    } catch {
      console.log('[CAMERA] Wrong address:', address);
    }
  }
  return urls;
}

/** Показывает камеру, пока она отвечает. false — картинки не было. */
async function showFirstWorking(urls, camera, signal) {
  for (const url of urls) {
    let shown = false;
    while (!signal.aborted && (await showFrames(url, camera, signal))) {
      shown = true;
      await wait(SNAPSHOT_INTERVAL, signal);
    }
    if (shown || signal.aborted) return true;
  }
  return false;
}

async function loadCameras() {
  const response = await klipperFetch(printer, '/server/webcams/list', { timeout: LIST_TIMEOUT });
  if (!response.ok) return []; // старый Moonraker не знает этого запроса
  const { result } = await response.json();
  return (result?.webcams || []).filter((camera) => camera.enabled !== false);
}

function updateCameraSelect(cameras) {
  select.hidden = cameras.length < 2;
  select.replaceChildren(...cameras.map(({ name }) => new Option(name, name)));
  const camera = cameras.find(({ name }) => name === selectedCamera) || cameras[0];
  if (camera) select.value = camera.name;
  return camera || {};
}

async function showKlipperCamera(signal) {
  const cameras = await loadCameras();
  if (signal.aborted) return true;
  const camera = updateCameraSelect(cameras);
  if (await showFirstWorking(getCameraUrls(camera, printer.webPort), camera, signal)) return true;

  // Порт веб-интерфейса мог быть указан неверно, а адрес камеры отсчитывается от него
  const webPort = await window.electronAPI.findPrinterWebPort(printer.ip);
  if (signal.aborted || !webPort || webPort === Number(printer.webPort)) return false;
  return showFirstWorking(getCameraUrls(camera, webPort), camera, signal);
}

function stop() {
  session?.abort();
  if (printer?.type === 'bambu') window.electronAPI.stopCameraUpdates(printer.id);
}

async function start() {
  stop();
  session = new AbortController();
  const { signal } = session;
  showMessage('camera_connecting');
  if (printer.type === 'bambu') {
    window.electronAPI.startCameraUpdates(printer.id);
    return;
  }

  while (!signal.aborted) {
    const shown = await showKlipperCamera(signal).catch((error) => {
      console.log('[CAMERA]', error.message);
      return false;
    });
    if (signal.aborted) return;
    showMessage(shown ? 'camera_connecting' : 'camera_no_answer');
    await wait(shown ? SNAPSHOT_INTERVAL : RETRY_INTERVAL, signal);
  }
}

async function loadPrinter() {
  printer = await window.electronAPI.getCameraPrinter();
  if (!printer) return;
  updateTexts();
  if (!document.hidden) start();
}

select.addEventListener('change', () => {
  selectedCamera = select.value;
  start();
});

// Свёрнутое окно не нагружает ни компьютер, ни принтер
document.addEventListener('visibilitychange', () => {
  if (!printer) return;
  if (document.hidden) stop();
  else start();
});

window.electronAPI.onCameraFrame(async (printerId, imageDataUrl) => {
  const { signal } = session;
  if (signal.aborted) return;
  try {
    const response = await fetch(imageDataUrl);
    await drawFrame(await response.blob(), {}, signal);
  } catch (error) {
    console.log('[CAMERA] Frame:', error.message);
  }
});
window.electronAPI.onCameraFailed(() => showMessage('camera_no_answer'));
window.electronAPI.onCameraPrinterChanged(loadPrinter);
window.electronAPI.onLanguageChanged(() => {
  loadLocalization();
  if (printer) updateTexts();
});

loadPrinter();
