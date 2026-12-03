import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { recoverTabbitAuth, withTabbitAuthRecovery } from "../lib/tabbit-auth.mjs"

const key = "auto-checkin#freegg-test"
const jwt = (sub, seconds) => "test." + Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + seconds })).toString("base64url") + ".signature"
const account = () => ({type:"api",accountId:"Freegg",key:jwt("4819",-60),metadata:{site:"https://freegg.app",kind:"new-api",source:"tabbit"}})
const expired = {outcome:"failed",message:"站点不认这个访问令牌（HTTP 401 · Unauthorized, invalid access token）"}

// A missing FreeGG eligibility/auth-error branch leaves the expired account unrecovered.
test("FreeGG access-token failure recovers once and retries the persisted account", async () => {
  const auth=account(), fresh={...auth,key:jwt("4819",900)}
  let recoveries=0, attempts=0
  const result=await withTabbitAuthRecovery({accountKey:key,auth,
    checkin:async a=>{attempts++;return a===fresh?{outcome:"inactive"}:expired},
    recover:async()=>{recoveries++;return {ok:true}},readAccount:()=>fresh})
  assert.equal(result.outcome,"inactive")
  assert.equal(recoveries,1)
  assert.equal(attempts,2)
})

test("FreeGG manual accounts, wrong kinds, and non-auth failures never recover", async () => {
  let contacts=0
  const recover=async()=>{contacts++;return {ok:false}}
  for(const auth of [
    {...account(),metadata:{...account().metadata,source:"manual"}},
    {...account(),metadata:{...account().metadata,kind:"sub2api"}},
    {...account(),site:"https://other.example"},
  ]) assert.equal(await withTabbitAuthRecovery({accountKey:key,auth,checkin:async()=>expired,recover}),expired)
  for(const result of [{outcome:"inactive"},{outcome:"captcha",message:"HTTP 401"},{outcome:"failed",message:"HTTP 500"}])
    assert.equal(await withTabbitAuthRecovery({accountKey:key,auth:account(),checkin:async()=>result,recover}),result)
  assert.equal(contacts,0)
})

// Run the generated browser program with real temp files/store; only external browser I/O is replaced.
async function fixture({refreshOK=true,valid=true,sub="4819",rotate=false}={}) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"freegg-recovery-"))
  const file=path.join(directory,"plugin-auth.json")
  const auth=account(), other={type:"api",key:"other-fixture",metadata:{site:"https://other.example"}}
  fs.writeFileSync(file,JSON.stringify({[key]:auth,other}))
  const token=jwt(sub,900)
  const response={url:()=>"https://freegg.app/api/user/auth/refresh",request:()=>({method:()=>"POST"}),ok:()=>refreshOK,json:async()=>({success:refreshOK,data:{access_token:token}})}
  const calls=[]
  const page={url:()=>"https://freegg.app/profile",waitForResponse:async predicate=>{assert.equal(predicate(response),true);return response},reload:async()=>{},goto:async()=>{throw Error("must retain claimed page")}}
  const context={request:{get:async()=>({ok:()=>valid,json:async()=>({success:valid,data:{id:4819}})})}}
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor
  try {
    const result=await recoverTabbitAuth({directory,accountKey:key,auth,runner:async(args,input)=>{
      calls.push(args)
      if(args[0]==="diagnose")return {ok:true,available:{tabs:[{tabId:123,url:"https://freegg.app/profile"}]}}
      if(args[0]==="nodejs"){
        if(rotate)fs.writeFileSync(file,JSON.stringify({[key]:{...auth,key:"concurrent-update"},other}))
        return {status:"succeeded",result:{value:await new AsyncFunction("page","context",input)(page,context)}}
      }
      return {ok:true}
    }})
    return {result,saved:JSON.parse(fs.readFileSync(file,"utf8")),auth,other,token,calls}
  }finally{fs.rmSync(directory,{recursive:true,force:true})}
}

test("FreeGG browser refresh validates and saves only its existing account without exposing credentials",async()=>{
  const f=await fixture()
  assert.equal(f.result.ok,true)
  assert.equal(f.saved[key].key,f.token)
  assert.equal(f.saved[key].metadata.source,"tabbit")
  assert.equal(f.saved[key].metadata.kind,"new-api")
  assert.deepEqual(f.saved.other,f.other)
  assert.doesNotMatch(JSON.stringify(f.result),/signature/)
  assert.deepEqual(f.calls.map(a=>a[0]),["diagnose","nodejs","finish"])
  assert.ok(!f.calls.at(-1).includes("--discard"))
})

test("FreeGG rejected session, invalid token, changed identity, and concurrent updates are never overwritten",async()=>{
  for(const options of [{refreshOK:false},{valid:false},{sub:"another-user"},{rotate:true}]){
    const f=await fixture(options)
    assert.equal(f.result.ok,false)
    assert.equal(f.saved[key].key,options.rotate?"concurrent-update":f.auth.key)
    assert.deepEqual(f.saved.other,f.other)
  }
})
