import {centerWorkflow, workspaceRoute, workspaceShell} from './workflow.js';
import {esc, icon} from './icons.js';
import {selectionFor} from './rig-model.js';
import {helpLink} from './help-link.js';
import {captureProgressState,participantView} from './participant-state.js';

const $ = id => document.getElementById(id);
$('app').innerHTML = workspaceShell(workspaceRoute('/capture'), 'Record synchronized images from the cameras and save a session for reconstruction.');
$('workspace-content').innerHTML = `
  <section class="work-section take-progress-panel" aria-labelledby="take-progress-heading"><div class="section-heading"><div class="field-help-label"><h2 id="take-progress-heading" tabindex="-1">Capture progress</h2>${helpLink('help-capture-progress','What do the capture stages and timer mean?')}</div></div><div id="take-progress"></div></section>
  <section class="work-section"><div class="section-heading"><h2>New session</h2>
    <a href="/participant.html" target="participant-display" class="button secondary">${icon('monitor',16)} Participant display</a></div>
    <form id="take-form"><div class="cal-fields"><label>Session name<input id="take-name" maxlength="64" value="Take" required></label>
    <div class="capture-field"><div class="field-help-label"><label for="take-count">Frames per camera</label>${helpLink('help-capture-frames','How many frames should I record?')}</div><input id="take-count" type="number" min="1" max="300" step="1" required></div>
    <div class="capture-field take-destination"><div class="field-help-label"><label for="take-folder">Save to folder</label>${helpLink('help-capture-folder','Where are my captures saved?')}</div><input type="text" id="take-folder" spellcheck="false" autocomplete="off" aria-describedby="take-folder-hint" disabled></div></div>
    <p id="take-folder-hint" class="rig-caption"></p>
    <fieldset id="take-cameras"><legend>Cameras to record</legend>
    <label>Capture from <select id="take-target"><option value="connected" selected>All connected phones</option>
    <option value="selected">Choose phones</option></select></label>
    <p id="take-connections" class="rig-caption"></p><div id="take-list">Loading cameras…</div></fieldset>
    <p id="take-setup" class="rig-caption"></p><p id="take-error" role="alert"></p>
    <button id="take-start" class="button primary" disabled>${icon('camera',17)} Record and save</button></form>
  </section>
  <section class="work-section" id="take-job" hidden><div class="section-heading"><h2 id="take-title"></h2></div>
    <p id="take-status" role="status"></p><p id="take-totals" class="rig-caption"></p>
    <p id="take-location" class="rig-caption"></p>
    <ul id="take-results"></ul><p id="take-skipped"></p><p id="take-message"></p><p id="take-warnings"></p>
    <div class="take-actions"><a id="take-review" class="button secondary" hidden>Open in Frame review</a>
    <button type="button" id="take-retry" class="button secondary" hidden>Retry missing transfers</button></div>
  </section>`;
centerWorkflow();
const phaseLabels = {preparing:'Preparing cameras and synchronizing clocks', recording:'Recording the synchronized sequence',
  transferring:'Saving images to this computer', saved:'Session saved', partial:'Session saved with missing images', failed:'Capture could not finish'};
let status, submitting = false, loading = false, inventory, previousList, selected = {}, submission = 0;
let progressMarkup='';
const allConnected = () => $('take-target').value === 'connected';
try { selected = JSON.parse(localStorage.getItem('rig-selection-v1') || '{}') || {}; } catch {}
function renderProgress() {
  const view=participantView(status?.participant),steps=[['preparing','Preparing'],['capturing','Capturing'],['saving','Saving'],['done','Complete']];
  const current=steps.findIndex(([phase])=>phase===view.phase),incomplete=view.phase==='interrupted';
  const html=`<ol class="take-progress-steps" aria-label="Capture stages">${steps.map(([phase,label],index)=>`<li class="${index===current?'active':current>index?'complete':''}" ${index===current?'aria-current="step"':''}><span>${current>index?'✓':index+1}</span><strong>${label}</strong></li>`).join('')}</ol>
    <div class="take-progress-summary"><p role="status">${incomplete?'Capture incomplete. Check the results below.':!view.phase?'Waiting for current capture status.':view.phase==='idle'?'Ready for a new session. Choose your cameras below.':view.phase==='saving'?esc(view.saving):view.phase==='done'?'All images saved to this computer. Open the session in Frame review.':view.phase==='capturing'&&view.timerLabel==='Waiting for cameras'?'Finishing recording. Waiting for the cameras to report completion.':view.phase==='capturing'?'Recording the synchronized sequence.':'Preparing cameras and synchronizing clocks.'}</p>
    ${view.phase==='capturing'?`<div class="take-countdown"><strong>${view.timer}</strong><span>${view.timer==='—'?'Waiting for timing':view.timerLabel}</span></div>`:''}</div>`;
  if(html!==progressMarkup){$('take-progress').innerHTML=html;progressMarkup=html;}
}
function render() {
  renderProgress();
  const job = status?.job;
  const locked = submitting || !status || Boolean(status.busy);
  $('take-cameras').disabled = submitting || !!status?.busy || !inventory;
  $('take-name').disabled = locked;
  $('take-count').disabled = locked;
  $('take-folder').disabled = locked || !status.supportsSaveFolder;
  const connectedCount = inventory?.filter(phone => phone.responding === true).length || 0;
  const unknownCount = inventory?.filter(phone => typeof phone.responding !== 'boolean').length || 0;
  $('take-connections').textContent = inventory ? `${connectedCount} of ${inventory.length} phones connected${unknownCount ? ' · ' + unknownCount + ' status unknown' : ''}` : '';
  const hasTargets = allConnected() ? connectedCount > 0 : inventory?.some(phone => selected[phone.id]);
  const unsupportedFolder = !status?.supportsSaveFolder && Boolean($('take-folder').value.trim());
  $('take-start').disabled = locked || unsupportedFolder || !!status?.setup || !hasTargets;
  $('take-setup').textContent = status?.setup || (status?.busy && !job ? 'Wait for the current rig operation to finish.' : '');
  $('take-job').hidden = !job;
  if (!job) return;
  $('take-title').textContent = job.name;
  $('take-status').textContent = phaseLabels[job.phase];
  $('take-location').textContent = job.directory ? 'Take folder · ' + job.directory : '';
  $('take-totals').textContent = job.reviewable ? `${job.savedOnPhone} of ${job.expected} images reported saved on phones · ${job.transferred} on this computer` : `${job.frameCount} frames requested per camera`;
  $('take-message').textContent = job.message || '';
  $('take-results').innerHTML = (job.phones || []).map(phone => {
    let line = phone.name;
    if (Number.isInteger(phone.saved)) {
      line += ` · ${phone.saved}/${job.frameCount} saved on phone`;
      if (phone.dropped) line += ` · ${phone.dropped} dropped`;
      if (phone.error) line += ' · ' + phone.error;
    }
    return '<li>' + esc(line) + '</li>';
  }).join('');
  $('take-skipped').textContent = job.skippedPhones?.length ? 'Skipped (no reply at start): ' + job.skippedPhones.map(p => p.name).join(', ') : '';
  $('take-warnings').textContent = job.warnings.join(' ');
  $('take-review').hidden = !job.reviewable;
  $('take-review').href = '/frames?' + new URLSearchParams({session:job.session});
  $('take-retry').hidden = !job.retryable;
  $('take-retry').disabled = locked;
}
async function readCaptureApi(path) {
  const response=await fetch('/api/rig/'+path,{cache:'no-store',signal:AbortSignal.timeout(6000)});
  if(path==='capture' && [404,405].includes(response.status))
    throw Error('Restart the web server with Ctrl+C and npm start to enable recording on this version.');
  const value=await response.json();
  if(!response.ok)throw Error(value.error || 'Request failed ('+response.status+').');
  return value;
}
function showCameras(phones) {
  if(!Array.isArray(phones))throw Error('The rig did not return a camera list.');
  inventory = phones;
  const list = JSON.stringify([allConnected(), phones]);
  if (previousList !== list) {
    selected = selectionFor(phones, selected);
    $('take-list').innerHTML = phones.map(p => {
      const connection = p.responding === true ? 'Connected' : p.responding === false ? 'No reply' : 'Status unknown';
      const details = `${esc(p.name)} <small>${esc(p.ip)} · ${connection}</small>`;
      if (allConnected()) return `<span>${details}</span>`;
      return `<label><input type="checkbox" value="${esc(p.id)}" ${selected[p.id]?'checked':''}> ${details}</label>`;
    }).join('') ||
      '<a href="/">Add cameras in Prepare rig</a>';
    previousList = list;
  }
}
async function refresh() {
  if (loading || submitting) return;
  loading = true;
  const version = submission;
  try {
    const [configRequest,capture] = await Promise.allSettled([
      readCaptureApi('config').then(value => {
        // The inventory can render while the first wireless check is pending.
        if (!inventory && version === submission && !submitting) {
          showCameras(value.config.phones);
          render();
        }
        return value;
      }), readCaptureApi('capture')
    ]);
    if (submitting || version !== submission) return;
    if(capture.status==='fulfilled')showCameras(capture.value.phones);
    else if(configRequest.status==='fulfilled')showCameras(configRequest.value.config.phones);
    else clearInventory(configRequest.reason.message);
    if(capture.status==='rejected')throw capture.reason;
    const next=capture.value;
    if (!$('take-count').dataset.initialized) {
      $('take-count').value = next.frameCount;
      $('take-count').dataset.initialized = 'true';
    }
    $('take-folder').placeholder = next.framesRoot;
    $('take-folder-hint').textContent = next.supportsSaveFolder
      ? 'Enter a folder path on the capture computer or leave blank for the default shown. Each take gets its own subfolder.'
      : 'Restart the web server to enable custom save folders.';
    if (!status) $('take-error').textContent = '';
    status = {...next,participant:next.participant||captureProgressState(next.job)};
  } catch (error) { status = null; $('take-error').textContent = 'Capture status unavailable. ' + error.message; }
  finally { loading = false; render(); }
}
function clearInventory(message) {
  inventory = undefined;
  previousList = undefined;
  $('take-list').textContent = 'Camera list unavailable. ' + message;
}
$('take-target').onchange = () => { if(inventory)showCameras(inventory); render(); };
$('take-list').onchange = event => {
  selected[event.target.value] = event.target.checked;
  try { localStorage.setItem('rig-selection-v1', JSON.stringify(selected)); } catch {}
  render();
};
async function submit(url, value) {
  if (submitting || !status || status.busy) return;
  submission++; submitting = true; render(); $('take-error').textContent = '';
  try {
    const response = await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Rig-Request':'1'},body:JSON.stringify(value)});
    const job = await response.json();
    if (!response.ok) throw Error(job.error);
    status = {...status, job, busy:'capture',participant:captureProgressState(job)};
    render();$('take-progress-heading').focus?.({preventScroll:true});$('take-progress-heading').scrollIntoView?.({block:'start',behavior:'smooth'});
  } catch (error) { $('take-error').textContent = error.message; }
  finally { submitting = false; render(); await refresh(); }
}
$('take-form').onsubmit = event => {
  event.preventDefault();
  if ($('take-start').disabled) return;
  const targets = allConnected() ? {target:'connected'} : {ids:inventory.filter(p=>selected[p.id]).map(p=>p.id)};
  const saveFolder=$('take-folder').value.trim();
  return submit('/api/rig/capture',{...targets,name:$('take-name').value,frameCount:$('take-count').valueAsNumber,
    ...(saveFolder ? {saveFolder} : {})});
};
$('take-retry').onclick = () => submit('/api/rig/capture-retry',{session:status.job.session});
await refresh();
setInterval(renderProgress,250);
setInterval(refresh,1500);
