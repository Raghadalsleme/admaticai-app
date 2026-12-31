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
    const request_key = field("key"), quality = field("quality"), brief = field("brief");
    const voice_language = field("language"), voice_dialect = field("accent");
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
    const previous = () => db.from("ad_requests").select("id")
      .eq("store_id",store.id).eq("request_key",request_key).maybeSingle();
    const prior = await previous();
    if (prior.error) return reply(500,"READ");
    if (prior.data) return reply(200,"SAVED",prior.data.id);
    const bucket = db.storage.from("product-images");
    const id = crypto.randomUUID();
    const image_path = store.id+"/"+id+"."+ext;
    const upload = await bucket.upload(image_path,image,{contentType:image.type,upsert:false});
    if (upload.error) return reply(500,"UPLOAD");
    const saved = await db.from("ad_requests").insert({
      id,store_id:store.id,request_key,image_path,quality,voice_language,voice_dialect,brief
    });
    if (!saved.error) return reply(201,"SAVED",id);
    const retry = await previous();
    if (!retry.error && retry.data?.id !== id && (saved.status<500 && saved.status>=400))
      await bucket.remove([image_path]);
    return retry.data ? reply(200,"SAVED",retry.data.id) : reply(500,"SAVE");
  } catch {
    return reply(500,"REQUEST");
  }
});
