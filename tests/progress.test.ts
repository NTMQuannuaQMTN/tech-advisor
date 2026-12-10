import {describe,it,expect} from 'vitest';
import {describeRunProgress} from '../src/web/progress.mjs';
describe('provider progress visibility',()=>{
 it('shows the actual current stage before a response completes',()=>{
  expect(describeRunProgress(['[llm] stage=analyze-profile attempt=1 call=2 started'],true)).toContain('Comparing your experience');
  expect(describeRunProgress(['[llm] stage=generate-candidates attempt=1 call=3 started'],true)).toContain('Preparing project plans');
 });
 it('shows retries rather than describing them as ordinary generation',()=>{
  expect(describeRunProgress(['[llm] stage=generate-candidates transient error, retry 1/2 in 1000ms'],true)).toContain('automatic retry 1 of 2');
 });
 it('shows the terminal provider failure when the request has ended',()=>{
  const log=['[llm] stage=generate-candidates attempt=1 call=3 started','[structured] failed: Stage "generate-candidates": provider request failed after 300s. Automatic retries stopped.'];
  expect(describeRunProgress(log,false)).toContain('Generation failed.');
  expect(describeRunProgress(log,false)).toContain('Automatic retries stopped.');
 });
});
