'use strict';

(() => {
  const needle = document.getElementById('miniCompassNeedle');
  const headingText = document.getElementById('compassHeading');
  const statusText = document.getElementById('compassStatus');
  const card = document.getElementById('miniCompassCard');
  const button = document.getElementById('enableCompass');

  if (!needle || !headingText || !statusText || !card || !button) return;

  let listening = false;
  let receivedReading = false;
  let hasAbsolute = false;
  let renderedAngle = 0;

  function normalize(value) {
    if (!Number.isFinite(value)) return null;
    return (value % 360 + 360) % 360;
  }

  function directionName(heading) {
    const names = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];
    return names[Math.round(heading / 45) % 8];
  }

  function applyAngle(targetDegrees) {
    const delta = ((targetDegrees - renderedAngle + 540) % 360) - 180;
    renderedAngle += delta;
    needle.style.transform = `translate(-50%,-50%) rotate(${renderedAngle.toFixed(1)}deg)`;
  }

  function showFallback(text = '固定北向參考') {
    card.classList.add('compass-fallback');
    applyAngle(0);
    headingText.textContent = '北向';
    statusText.textContent = text;
  }

  function update(heading, isAbsolute) {
    const normalized = normalize(heading);
    if (normalized === null) return;
    if (isAbsolute) hasAbsolute = true;
    else if (hasAbsolute) return;

    receivedReading = true;
    card.classList.remove('compass-fallback');
    applyAngle(-normalized);
    headingText.textContent = `${directionName(normalized)} ${Math.round(normalized)}°`;
    statusText.textContent = isAbsolute ? '目前裝置朝向' : '相對朝向參考';
    button.classList.add('hidden');
  }

  function handleOrientation(event) {
    if (typeof event.webkitCompassHeading === 'number' && Number.isFinite(event.webkitCompassHeading)) {
      update(event.webkitCompassHeading, true);
      return;
    }
    if (typeof event.alpha === 'number' && Number.isFinite(event.alpha)) {
      const screenAngle = window.screen?.orientation?.angle || window.orientation || 0;
      const isAbsolute = event.type === 'deviceorientationabsolute' || event.absolute === true;
      update(360 - event.alpha + screenAngle, isAbsolute);
    }
  }

  function startListening() {
    if (listening) return;
    if ('ondeviceorientationabsolute' in window) {
      window.addEventListener('deviceorientationabsolute', handleOrientation, true);
    }
    window.addEventListener('deviceorientation', handleOrientation, true);
    listening = true;
    statusText.textContent = '正在讀取方向…';
    setTimeout(() => {
      if (!receivedReading) showFallback('感測器無讀值，顯示北向');
    }, 3000);
  }

  async function enableCompass() {
    try {
      if (typeof DeviceOrientationEvent === 'undefined') {
        showFallback('此裝置不支援方向感測');
        button.classList.add('hidden');
        return;
      }

      if (typeof DeviceOrientationEvent.requestPermission === 'function') {
        const permission = await DeviceOrientationEvent.requestPermission();
        if (permission !== 'granted') {
          showFallback('方向權限未開啟');
          return;
        }
      }

      startListening();
    } catch (error) {
      console.warn(error);
      showFallback('無法啟用方向感測');
    }
  }

  button.addEventListener('click', enableCompass);
  showFallback();

  if (typeof DeviceOrientationEvent === 'undefined') {
    button.classList.add('hidden');
    showFallback('此裝置不支援方向感測');
  } else if (typeof DeviceOrientationEvent.requestPermission === 'function') {
    button.classList.remove('hidden');
    statusText.textContent = '點按鈕啟用朝向';
  } else {
    button.classList.add('hidden');
    startListening();
  }
})();
