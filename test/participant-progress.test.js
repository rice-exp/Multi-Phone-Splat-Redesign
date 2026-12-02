import test from 'node:test';
import assert from 'node:assert/strict';
import {captureProgressState,participantView} from '../public/js/participant-state.js';

test('recording countdown advances between snapshots without advancing the actual capture phase',()=>{
  const started=100000,job={phase:'recording',name:'Take',recordingStartedAt:started,recordingDurationMs:6000};
  const state=captureProgressState(job,started+1000);
  assert.equal(state.remaining,5);assert.equal(state.remainingEstimated,true);
  assert.equal(participantView(state,started+1000).timer,'00:05');
  assert.equal(participantView(state,started+2200).timer,'00:04');
  const stillRecording=captureProgressState(job,started+7000),view=participantView(stillRecording,started+7000);
  assert.equal(view.phase,'capturing');assert.equal(view.timer,'00:00');assert.equal(view.timerLabel,'Waiting for cameras');
  assert.match(view.instruction,/Finishing recording/);
  assert.equal(participantView(state,started+7000).phase,null,'stale status must not keep a countdown alive');
});

test('saving, retry and incomplete states never claim a complete take',()=>{
  const job={phase:'transferring',name:'Test',transferred:3,expected:8};
  let view=participantView(captureProgressState(job));
  assert.equal(view.phase,'saving');assert.equal(view.timer,'—');assert.match(view.saving,/3 of 8/);
  job.phase='partial';view=participantView(captureProgressState(job));assert.equal(view.phase,'interrupted');
  job.phase='transferring';assert.equal(participantView(captureProgressState(job)).phase,'saving');
  job.phase='saved';job.transferred=8;assert.equal(participantView(captureProgressState(job)).phase,'done');
  const legacy=captureProgressState({phase:'recording',name:'Older server'});
  assert.equal(legacy.remaining,null);assert.equal(participantView(legacy).timer,'—');
});
