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

import { mkdtempSync, readFileSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_SCHEMA_VERSION, hashSessionFilePath, resourceIdFor, sha256OfString, inspectionIdFor } from "@rhinos0608/pi-workspace-protocol";
import { createPatchTool } from "../src/patch.js";
import { createPriorAuthorityStore } from "../src/context/evidence-authority.js";
import { getEditModeSpec } from "../src/edit-modes/index.js";

test("abort after first grouped write rolls back before durable commit", async () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),"mutation-cancellation-")));
  const previous=process.env.PI_SMARTEDIT_RECOVERY_DIR;
  process.env.PI_SMARTEDIT_RECOVERY_DIR=join(root,"recovery");
  try {
    const sessionFilePath=join(root,"session.jsonl");
    const a=join(root,"a.txt"), b=join(root,"b.txt");
    writeFileSync(sessionFilePath,"");
    writeFileSync(a,"alpha\n");writeFileSync(b,"beta\n");
    const store=createPriorAuthorityStore({sessionFilePath,canonicalWorkspaceRoot:root});
    const sessionId=hashSessionFilePath(sessionFilePath);
    store.record({
      schemaVersion:PROTOCOL_SCHEMA_VERSION,sessionId,workspaceRoot:root,canonicalWorkspaceRoot:root,createdAt:new Date().toISOString(),
      inspectionId:inspectionIdFor({sessionId,workspaceRoot:root,resources:[{canonicalPath:a},{canonicalPath:b}]}),
      resources:[{canonicalPath:a,content:"alpha\n"},{canonicalPath:b,content:"beta\n"}].map(({canonicalPath,content})=>({
        canonicalPath,resourceId:resourceIdFor({canonicalPath,kind:"full"}),kind:"full",coverage:"full-file",
        allowedRanges:[{startLine:1,endLine:2}],fullFileSha256:sha256OfString(content),fresh:true,
      })),
    });
    const tool=createPatchTool({
      editMode:getEditModeSpec("text"),getSessionFilePath:()=>sessionFilePath,getCanonicalWorkspaceRoot:()=>root,getPriorAuthority:()=>store,
      getRpcClient:()=>({request:async()=>{throw Error("unexpected RPC");},dispose:()=>{}}),
    });
    const c=new AbortController();let sawWrite=false;
    await assert.rejects(tool.execute("fixture-abort", {
      edits:[{path:"a.txt",oldText:"alpha",newText:"ALPHA"},{path:"b.txt",oldText:"beta",newText:"BETA"}],
    },c.signal,(update)=>{
      if(update.content.some(block=>block.text.includes("wrote "))){sawWrite=true;c.abort();}
    },{cwd:root,hasUI:false}),{name:"AbortError"});
    assert.equal(sawWrite,true,"cancellation must occur after a real grouped write");
    assert.equal(readFileSync(a,"utf8"),"alpha\n");
    assert.equal(readFileSync(b,"utf8"),"beta\n");
  } finally {
    if(previous===undefined)delete process.env.PI_SMARTEDIT_RECOVERY_DIR;
    else process.env.PI_SMARTEDIT_RECOVERY_DIR=previous;
    rmSync(root,{recursive:true,force:true});
  }
});
