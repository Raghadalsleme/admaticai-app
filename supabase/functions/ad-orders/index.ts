import { AwsClient } from "npm:aws4fetch@1.0.20";
function media(key:string){
  const get=(n:string)=>Deno.env.get("R2_"+n)?.trim();
  const account=get("ACCOUNT_ID"), bucket=get("BUCKET_NAME");
  const accessKeyId=get("ACCESS_KEY_ID"),secretAccessKey=get("SECRET_ACCESS_KEY");
  if(!account || !/^[a-f0-9]{32}$/i.test(account) || bucket!=="admaticai-media" || !accessKeyId || !secretAccessKey) throw Error("R2_CONFIG");
  const client=new AwsClient({accessKeyId,secretAccessKey,service:"s3",region:"auto",retries:1});
  const path="https://"+account+".r2.cloudflarestorage.com/"+bucket+"/"+key.split("/").map(encodeURIComponent).join("/");
  return {client,path};
}
import { createClient } from "npm:@supabase/supabase-js@2";

const origin = "https://raghadalsleme.github.io";
const headers = {"Access-Control-Allow-Origin":origin,"Access-Control-Allow-Headers":"content-type, authorization","Access-Control-Allow-Methods":"POST, OPTIONS","Cache-Control":"no-store"};
const send = (value:object,status=200)=>Response.json(value,{headers,status});
const fail = (error:string,status=400)=>send({error},status);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const options = {auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}};

Deno.serve(async req=>{
  if(req.headers.get("origin")!==origin) return fail("ORIGIN",403);
  if(req.method==="OPTIONS") return new Response(null,{status:204,headers});
  if(req.method!=="POST" || !req.headers.get("content-type")?.startsWith("application/json")) return fail("METHOD",405);
  try {
    const url=Deno.env.get("SUPABASE_URL")!;
    const db=createClient(url,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,options);
    const body=await req.json();
    const {action,id}=body;
    const adminId=Deno.env.get("ADMIN_USER_ID")?.trim();
    let store:string|undefined;
    if(action==="mine" || action==="download"){
      if(typeof body.token!=="string" || !body.token) return fail("SESSION",401);
      const r=await fetch(url+"/functions/v1/verify-salla-session",{
        method:"POST",headers:{"Content-Type":"application/json","Origin":origin},
        body:JSON.stringify({token:body.token}),signal:AbortSignal.timeout(10000)
      });
      if(!r.ok) return fail("SESSION",401);
      const s=await r.json();
      if(s.ok!==true || !/^[1-9][0-9]*$/.test(String(s.merchant_id))) return fail("SESSION",401);
      const match=await db.from("stores").select("id").eq("salla_store_id",String(s.merchant_id)).single();
      if(!match.data?.id) return fail("STORE",403);
      store=match.data.id;
    }else{
      if(!adminId || !uuid.test(adminId)) return fail("ADMIN_CONFIG",503);
      const auth=createClient(url,Deno.env.get("SUPABASE_ANON_KEY")!,options).auth;
      if(action==="login"){
        if(typeof body.email!=="string" || typeof body.password!=="string")return fail("LOGIN",401);
        const {data,error}=await auth.signInWithPassword({email:body.email,password:body.password});
        if(error || !data.session || data.user?.id!==adminId) return fail("LOGIN",401);
        return send({access:data.session.access_token});
      }
      const jwt=req.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
      if(!jwt) return fail("LOGIN",401);
      const user=await auth.getUser(jwt);
      if(user.error || user.data.user?.id!==adminId) return fail("LOGIN",403);
    }
    const table=()=>db.from("ad_requests");
    if(action==="list" || action==="mine"){
      const page=Number.isSafeInteger(body.page)&&body.page>=0?body.page:0;
      let q=table().select("id,brief,quality,voice_language,voice_dialect,status,created_at",{count:"exact"});
      if(store) q=q.eq("store_id",store);
      if(!store && ["pending","in_progress","completed","cancelled"].includes(body.filter))q=q.eq("status",body.filter);
      if(!store && body.search){
        if(!uuid.test(body.search))return fail("ID");
        q=q.eq("id",body.search);
      }
      const result=await q.order("created_at",{ascending:false}).order("id").range(page*15,page*15+14);
      return result.error?fail("LIST",500):send({rows:result.data,count:result.count});
    }
    if(typeof id!=="string" || !uuid.test(id))return fail("ID");
    let lookup=table().select("store_id,image_path,video_path,status").eq("id",id);
    if(store) lookup=lookup.eq("store_id",store);
    const {data:row}=await lookup.single();
    if(!row)return fail("NOT_FOUND",404);
    const folder=row.store_id+"/"+id;
    const videos=db.storage.from("ad-videos");
    const download=async(key:string,seconds:number)=>{
      const {client,path}=media(key);
      const signed=await client.sign(path+"?X-Amz-Expires="+seconds,{method:"GET",aws:{signQuery:true}});
      return send({url:signed.url});
    };
    if(action==="download" || action==="video"){
      if(row.status==="completed" && row.video_path?.startsWith("r2:videos/"+folder+"/")){
        const file=row.video_path.split("/").pop();
        if(!file?.endsWith(".mp4") || !uuid.test(file.slice(0,-4)))return fail("VIDEO_PATH");
        return await download("videos/"+folder+"/"+file,600);
      }
      if(row.status!=="completed" || !row.video_path?.startsWith(folder+"/"))return fail("NOT_READY",409);
      const link=await videos.createSignedUrl(row.video_path,600,{download:"AdMatic-"+id+".mp4"});
      return link.data?send({url:link.data.signedUrl}):fail("VIDEO",500);
    }
    if(store) return fail("DENIED",403);
    if(action==="image"){
      if(["jpeg","png","webp"].some(ext=>row.image_path==="r2:images/"+folder+"."+ext))
        return await download(row.image_path.slice(3),300);
      if(!["jpeg","png","webp"].some(ext=>row.image_path===folder+"."+ext))return fail("IMAGE_PATH");
      const link=await db.storage.from("product-images").createSignedUrl(row.image_path,300,{download:true});
      return link.data?send({url:link.data.signedUrl}):fail("IMAGE",500);
    }
    if(action==="start"){
      const update=await table().update({status:"in_progress"}).eq("id",id).eq("status","pending").select("id").single();
      return update.data?send({ok:true}):fail("STATUS",409);
    }
    if(row.status!=="in_progress")return fail("STATUS",409);
    if(action==="prepare"){
      const file=crypto.randomUUID();
      const {client,path}=media("videos/"+folder+"/"+file+".mp4");
      const sign=await client.sign(path+"?X-Amz-Expires=600",{method:"PUT",
        headers:{"Content-Type":"video/mp4","If-None-Match":"*","Content-Disposition":'attachment; filename="AdMatic-'+id+'.mp4"'},
        aws:{signQuery:true,allHeaders:true}});
      return send({url:sign.url,file,r2:true});
    }
    if(action==="finish" && typeof body.file==="string" && uuid.test(body.file)){
      const name=body.file+".mp4";
      const {client,path}=media("videos/"+folder+"/"+name);
      const info=await client.fetch(path,{method:"HEAD"});
      const size=Number(info.headers.get("content-length"));
      if(!info.ok || info.headers.get("content-type")!=="video/mp4" || !(size>0 && size<=52428800))return fail("INVALID_FILE");
      const saved=await table().update({video_path:"r2:videos/"+folder+"/"+name,status:"completed"}).eq("id",id).eq("status","in_progress").select("id").single();
      return saved.data?send({ok:true}):fail("STATUS",409);
    }
    return fail("ACTION");
  }catch(e){return fail(e instanceof Error && e.message==="R2_CONFIG"?"R2_CONFIG":"REQUEST",500)}
});
