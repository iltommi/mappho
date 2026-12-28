import { viewOpened, viewClosed } from './nav.js';

export function waitForVisible() {
  if (document.visibilityState !== 'hidden') return Promise.resolve();
  return new Promise(resolve => {
    const fn = () => { if (document.visibilityState !== 'hidden') { document.removeEventListener('visibilitychange', fn); resolve(); } };
    document.addEventListener('visibilitychange', fn);
  });
}

// Modal question. `buttons` is [{ label, value, primary }]; the back button
// resolves to `backValue`.
function ask(text, buttons, backValue) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:6000;display:flex;align-items:center;justify-content:center';

    const box = document.createElement('div');
    box.setAttribute('role', 'dialog');
    box.style.cssText = 'background:#16213e;border:1px solid #334155;border-radius:12px;padding:20px 24px;max-width:320px;width:90vw;display:flex;flex-direction:column;gap:14px';

    const msg = document.createElement('p');
    msg.style.cssText = 'color:#e2e8f0;margin:0;font-size:.95rem;text-align:center;line-height:1.4;overflow-wrap:anywhere';
    msg.textContent = text;

    // No parent restore: the flow awaiting this answer decides what shows next.
    const done = value => { overlay.remove(); viewClosed('dialog', { restoreParent: false }); resolve(value); };

    const btns = document.createElement('div');
    btns.style.cssText = 'display:flex;gap:10px';
    for (const { label, value, primary } of buttons) {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.style.cssText = `flex:1;padding:10px 6px;border:none;border-radius:8px;background:${primary ? '#2563eb' : '#334155'};color:${primary ? '#fff' : '#e2e8f0'};font-size:.9rem;cursor:pointer`;
      btn.addEventListener('click', () => done(value));
      btns.appendChild(btn);
    }

    box.append(msg, btns);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    viewOpened('dialog', { close: () => done(backValue) });
  });
}

const plural = (n, noun) => `${n} ${noun}${n !== 1 ? 's' : ''}`;

// For a job interrupted by an app kill. Resolves to 'resume', 'discard', or
// 'later' (also the back button) — only an explicit tap throws the work away.
// `label` names the kind of job, since more than one can be waiting.
export function askResume(count, label) {
  return ask(`A ${label} was interrupted with ${plural(count, 'photo')} left. Resume?`, [
    { label: '▶ Resume', value: 'resume', primary: true },
    { label: 'Later',    value: 'later' },
    { label: 'Discard',  value: 'discard' },
  ], 'later');
}

export function askRetry(count, noun) {
  return ask(`${plural(count, noun)} couldn't be processed. Retry?`, [
    { label: '↺ Retry', value: true, primary: true },
    { label: 'Skip',    value: false },
  ], false);
}

export function askConfirm(text, okLabel) {
  return ask(text, [
    { label: okLabel,  value: true, primary: true },
    { label: 'Cancel', value: false },
  ], false);
}
