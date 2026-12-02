// Only an observed capture job may light a participant stage. A working
// websocket/HTTP connection, camera pipeline or old demo message is not a take.
export function captureProgressState(job,now=Date.now()) {
  const phases={preparing:'preparing',recording:'capturing',transferring:'saving',saved:'done',partial:'interrupted',failed:'interrupted'};
  const timed=job?.phase==='recording'&&Number.isFinite(job.recordingStartedAt)&&Number.isFinite(job.recordingDurationMs)&&job.recordingDurationMs>0;
  return {available:true,phase:phases[job?.phase]||'idle',sessionName:job?.name||null,updatedAt:now,
    remaining:timed?Math.max(0,job.recordingDurationMs-Math.max(0,now-job.recordingStartedAt))/1000:null,remainingEstimated:timed,
    transferred:job?.transferred,expected:job?.expected};
}

export function participantView(state,now=Date.now()) {
  const unavailable={phase:null,timer:'—',timerLabel:'Time left',saving:'',session:'No active capture status',instruction:'Wait for the operator. Capture status is not connected.',connection:'Capture status unavailable'};
  if(!state||state.available!==true||state.simulation===true)return unavailable;
  const phases=['idle','preparing','capturing','saving','done','cancelled','interrupted'];
  if(!phases.includes(state.phase)||!Number.isFinite(state.updatedAt)||state.updatedAt>now+1000||now-state.updatedAt>5000)return {...unavailable,instruction:'Capture status is out of date. Wait for the operator.',connection:'Capture status out of date'};
  const instructions={idle:'Wait for the operator.',preparing:'Stay in position while the cameras synchronize.',capturing:'Follow the operator’s instructions.',saving:'Recording has ended. The operator is saving the images.',done:'Session saved. Wait for the operator.',cancelled:'Capture stopped. Wait for the operator.',interrupted:'Wait for the operator to check this take.'};
  const remaining=typeof state.remaining==='number'&&Number.isFinite(state.remaining)&&state.remaining>=0?Math.ceil(Math.max(0,state.remaining-Math.max(0,now-state.updatedAt)/1000)):null;
  const finishing=state.phase==='capturing'&&state.remainingEstimated&&remaining===0;
  const saving=Number.isInteger(state.transferred)&&Number.isInteger(state.expected)&&state.expected>0&&state.transferred>=0&&state.transferred<=state.expected?`${state.transferred} of ${state.expected} images saved to the computer`:'Saving images to the computer';
  return {phase:state.phase,timer:state.phase==='capturing'&&remaining!==null?`${String(Math.floor(remaining/60)).padStart(2,'0')}:${String(remaining%60).padStart(2,'0')}`:'—',
    timerLabel:finishing?'Waiting for cameras':state.remainingEstimated?'Estimated time left':'Time left',saving,
    session:typeof state.sessionName==='string'&&state.sessionName.trim()?state.sessionName:'Waiting for a session',instruction:finishing?'Finishing recording. Keep following the operator’s instructions until Saving.':instructions[state.phase],connection:'Capture status connected'};
}
