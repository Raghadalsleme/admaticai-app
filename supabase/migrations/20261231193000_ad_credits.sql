BEGIN;
ALTER TABLE public.ad_requests ADD COLUMN IF NOT EXISTS wants_voice boolean NOT NULL DEFAULT true;

CREATE OR REPLACE FUNCTION public.ad_balance(p_store uuid)
RETURNS TABLE(credit_id uuid, plan_name text, total int, cinematic int, voice int, ends_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
 SELECT c.id,p.name,c.videos_remaining,c.cinematic_remaining,c.voiceovers_remaining,
        least(c.period_end,s.expires_at)
 FROM public.store_credits c
 JOIN public.subscriptions s ON s.id=c.subscription_id AND s.store_id=c.store_id
 JOIN public.plans p ON p.id=s.plan_id
 WHERE c.store_id=p_store AND s.status='active'
 AND s.started_at<=now() AND s.expires_at>now()
 AND c.period_start<=now() AND c.period_end>now()
 ORDER BY c.period_start DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.ad_balance(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ad_balance(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.charge_ad_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  cid uuid;
  cine int;
BEGIN
  IF NEW.quality IS NULL OR NEW.quality NOT IN ('standard','cinematic') THEN
    RAISE EXCEPTION 'INVALID_QUALITY';
  END IF;
  cine := (NEW.quality='cinematic')::int;
  SELECT credit_id INTO cid FROM public.ad_balance(NEW.store_id);
  IF cid IS NULL THEN RAISE EXCEPTION 'NO_PLAN'; END IF;
  UPDATE public.store_credits
    SET videos_remaining=videos_remaining-1,
        cinematic_remaining=cinematic_remaining-cine,
        voiceovers_remaining=voiceovers_remaining-NEW.wants_voice::int,
        updated_at=now()
    WHERE id=cid AND store_id=NEW.store_id AND videos_remaining>0
      AND (CASE WHEN cine=1 THEN cinematic_remaining>0
                ELSE videos_remaining>cinematic_remaining END)
      AND (NOT NEW.wants_voice OR voiceovers_remaining>0);
  IF NOT FOUND THEN RAISE EXCEPTION 'QUOTA_LIMIT'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.charge_ad_insert() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS charge_ad_once ON public.ad_requests;
CREATE TRIGGER charge_ad_once AFTER INSERT ON public.ad_requests
FOR EACH ROW EXECUTE FUNCTION public.charge_ad_insert();
COMMIT;

SELECT b.plan_name, b.total, b.total-b.cinematic AS standard,
       b.cinematic, b.voice, b.ends_at
FROM public.stores s CROSS JOIN LATERAL public.ad_balance(s.id) b;