import {checkHomeworks} from '../src/jobs/homeworks.ts';
import assert from 'node:assert/strict';
import test from 'node:test';

test('a stale ED homework snapshot cannot mark newer rows as deleted',async()=>{
  const result=await checkHomeworks({
    ED_CLIENT:{fetch:async()=>Response.json({_mirror:true,code:200,data:{'2026-03-01':[{idDevoir:7}]}})},
    SCHOOL_DATA:{prepare(){assert.fail('stale data must not start a diff')}}
  });
  assert.equal(result.skipped,'offline mirror');
});
