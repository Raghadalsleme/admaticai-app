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
const headers = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
  "Cache-Control": "no-store"
};
const reply = (status: number, code: string, id?: string) =>
  Response.json({code,id}, {status,headers});

Deno.serve(async req => {
  if (req.headers.get("origin") !== origin) return reply(403,"ORIGIN");
  if (req.method === "OPTIONS") return new Response(null,{status:204,headers});
  if (req.method !== "POST") return reply(405,"METHOD");
  const url = Deno.env.get("SUPABASE_URL");
  const secret = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !secret) return reply(500,"CONFIG");
  if (Number(req.headers.get("content-length")) > 5500000) return reply(413,"SIZE");
  try {
    const form = await req.formData();
    const field = (key:string) => String(form.get(key) ?? "").trim();
    const token = field("token");
    if (!token || token.length > 16000) return reply(401,"SESSION");
    const check = await fetch(url+"/functions/v1/verify-salla-session",{
      method:"POST", headers:{"Content-Type":"application/json","Origin":origin},
      body:JSON.stringify({token}),signal:AbortSignal.timeout(10000)
    });
    if (!check.ok) return reply(check.status>=500?503:401,"SESSION");
    const session = await check.json();
    if (session.ok !== true || !/^[1-9][0-9]*$/.test(String(session.merchant_id)))
      return reply(401,"SESSION");
    const db = createClient(url,secret,{auth:{persistSession:false,autoRefreshToken:false}});
    const {data:store,error} = await db.from("stores").select("id")
      .eq("salla_store_id",String(session.merchant_id)).maybeSingle();
    if (error || !store) return reply(error?500:403,"STORE");
    if(field("action")==="balance"){
      const q=await db.rpc("ad_balance",{p_store:store.id}).maybeSingle();
      if(q.error)return reply(503,"BALANCE");
      return Response.json({code:"BALANCE",balance:q.data},{headers});
    }
    const wants_voice=field("voice")!=="off";
    const request_key = field("key"), quality = field("quality"), brief = field("brief");
    const voice_language = field("language"), voice_dialect = wants_voice ? field("accent") : "بدون تعليق صوتي / No voiceover";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request_key)
      || !["standard","cinematic"].includes(quality) || !brief || brief.length>3000
      || !["ar","en"].includes(voice_language) || !voice_dialect || voice_dialect.length>100)
      return reply(400,"FIELDS");
    const image = form.get("image");
    if (!(image instanceof File) || image.size>5242880 || image.size<12) return reply(400,"IMAGE");
    const bytes = new Uint8Array(await image.slice(0,12).arrayBuffer());
    const starts = (...prefix:number[])=>prefix.every((n,i)=>bytes[i]===n);
    const ext = starts(255,216,255)?"jpeg":starts(137,80,78,71,13,10,26,10)?"png":
      starts(82,73,70,70) && String.fromCharCode(...bytes.slice(8))==="WEBP"?"webp":"";
    if (!ext || image.type!=="image/"+ext) return reply(400,"IMAGE");
    async function confirmSaved(status:number, row:{id:string; notified_at?:string|null}) {
      const key = Deno.env.get("RESEND_API_KEY")?.trim();
      const to = Deno.env.get("ADMIN_EMAIL")?.trim();
      if (!row.notified_at && key && to) {
        try {
          const res = await fetch("https://api.resend.com/emails", {
            method:"POST", signal:AbortSignal.timeout(5000),
            headers:{"Content-Type":"application/json", Authorization:"Bearer "+key,
              "Idempotency-Key":"ad-request/"+row.id},
            body:JSON.stringify({
              from:Deno.env.get("RESEND_FROM") || "AdMatic AI <onboarding@resend.dev>",
              to:[to], subject:"AdMatic AI | طلب إعلان جديد " + row.id.slice(0,8),
              text:"وصلك طلب إعلان جديد.\nرقم الطلب: "+row.id+"\nافتحي جدول ad_requests في Supabase للاطلاع على التفاصيل."
            })
          });
          if (res.ok && (await res.json()).id) {
            const update = await db.from("ad_requests").update({notified_at:new Date().toISOString()})
              .eq("id",row.id).eq("store_id",store!.id).is("notified_at",null);
            if (update.error) console.error("NOTIFICATION_MARK_FAILED");
          } else console.error("NOTIFICATION_REJECTED",res.status);
        } catch { console.error("NOTIFICATION_UNCONFIRMED"); }
      }
      return reply(status,"SAVED",row.id);
    }
    const previous = () => db.from("ad_requests").select("id,notified_at")
      .eq("store_id",store.id).eq("request_key",request_key).maybeSingle();
    const prior = await previous();
    if (prior.error) return reply(500,"READ");
    if (prior.data) return confirmSaved(200,prior.data);
    const balance=await db.rpc("ad_balance",{p_store:store.id}).maybeSingle();
    if(balance.error)return reply(503,"BALANCE");
    const b=balance.data as {total:number;cinematic:number;voice:number}|null;
    if(!b)return reply(409,"NO_PLAN");
    if(b.total<=0 || (quality==="cinematic"?b.cinematic<=0:b.total<=b.cinematic) || (wants_voice && b.voice<=0))return reply(409,"QUOTA_LIMIT");
    const id = crypto.randomUUID();
    const key="images/"+store.id+"/"+id+"."+ext;
    const image_path="r2:"+key;
    const {client,path}=media(key);
    const upload=await client.fetch(path,{method:"PUT",body:await image.arrayBuffer(),
      headers:{"Content-Type":image.type,"Content-Disposition":'attachment; filename="product.'+ext+'"',"If-None-Match":"*"}});
    if(!upload.ok)return reply(500,"R2_UPLOAD");
    const saved = await db.from("ad_requests").insert({
      id,store_id:store.id,request_key,image_path,quality,voice_language,voice_dialect,brief,wants_voice
    });
    if (!saved.error) return confirmSaved(201,{id});
    const retry = await previous();
    if (!retry.error && retry.data?.id !== id && (saved.status<500 && saved.status>=400))
      await client.fetch(path,{method:"DELETE"});
    if(!retry.data && ["NO_PLAN","QUOTA_LIMIT"].includes(saved.error.message))return reply(409,saved.error.message);
    return retry.data ? confirmSaved(200,retry.data) : reply(500,"SAVE");
  } catch {
    return reply(500,"REQUEST");
  }
});
