import { test } from "node:test";
import assert from "node:assert/strict";
import { executeMutationKernel } from "../src/mutation/kernel.js";
import type { MutationKernelInvocation } from "../src/mutation/kernel.js";

function invocation(signal:AbortSignal,prepare:MutationKernelInvocation["prepare"]): MutationKernelInvocation {
  return {toolCallId:"test-cancel",params:{},signal,onUpdate:undefined,ctx:{cwd:process.cwd()},tool:"edit",prepare};
}

test("pre-aborted mutation does not enter evidence or transaction planning",async()=>{
  let calls=0;
  await assert.rejects(executeMutationKernel({} as never,invocation(AbortSignal.abort(),async()=>{
    calls++;throw Error("unexpected planning");
  })),{name:"AbortError"});
  assert.equal(calls,0);
});

test("abort during async planning does not start transaction",async()=>{
  const c=new AbortController();
  await assert.rejects(executeMutationKernel({} as never,invocation(c.signal,async()=>{
    c.abort();
    return {ok:true,value:{} as never};
  })),{name:"AbortError"});
});
