-- P6-06d (ADR 0086; owner rulings D2, D5, condition C6): e-mail domain
-- claims in the global directory. Hand-written, applied by
-- migrateDirectory() as directory_owner in bricx_directory.
-- 1. directory.blocked_domains: the free-mail denylist, seeded from
--    @bricx/db FREE_MAIL_DOMAINS (the one source of truth; a test asserts
--    this table equals the constant). FORCE RLS; directory_owner only.
-- 2. directory.claim_domain(p_domain, p_org) and
--    directory.release_domain(p_domain, p_org): SECURITY DEFINER, owned by
--    directory_owner, pinned search_path, fully qualified names, no
--    dynamic SQL, no PUBLIC execute (the directory guard allows exactly
--    these two signatures, migrate.ts DIRECTORY_ALLOWED_DEFINERS).
--    claim: a blocked domain is refused (P6002) and never written; an
--    organisation the directory does not know is 23503; the shape is the
--    table CHECK (23514). Returns claimed, already_yours (a retry) or
--    held_elsewhere, never an organisation id; first verifier holds (D5).
--    release: deletes the row only when p_org holds it; released or
--    not_held (idempotent).
-- 3. directory_domain_writer (created by 02-directory.sh): USAGE on schema
--    directory and EXECUTE on the two functions; no table privilege.
-- Messages name no value.
CREATE TABLE directory.blocked_domains (
  domain text PRIMARY KEY
    CONSTRAINT blocked_domains_domain_shape CHECK (
      domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'
      AND length(domain) <= 253)
);
--> statement-breakpoint
ALTER TABLE directory.blocked_domains ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE directory.blocked_domains FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY owner_all ON directory.blocked_domains TO directory_owner
  USING (true) WITH CHECK (true);
--> statement-breakpoint
INSERT INTO directory.blocked_domains (domain) VALUES
  ('10minutemail.com'),
  ('126.com'),
  ('163.com'),
  ('abv.bg'),
  ('aim.com'),
  ('alice.it'),
  ('aol.co.uk'),
  ('aol.com'),
  ('aol.de'),
  ('aol.fr'),
  ('att.net'),
  ('bellsouth.net'),
  ('bigpond.com'),
  ('bk.ru'),
  ('blueyonder.co.uk'),
  ('btinternet.com'),
  ('charter.net'),
  ('comcast.net'),
  ('cox.net'),
  ('daum.net'),
  ('discard.email'),
  ('dispostable.com'),
  ('duck.com'),
  ('earthlink.net'),
  ('email.com'),
  ('email.cz'),
  ('email.it'),
  ('emailondeck.com'),
  ('fastmail.com'),
  ('fastmail.fm'),
  ('free.fr'),
  ('freemail.hu'),
  ('getnada.com'),
  ('gmail.com'),
  ('gmx.at'),
  ('gmx.ch'),
  ('gmx.com'),
  ('gmx.de'),
  ('gmx.fr'),
  ('gmx.net'),
  ('gmx.us'),
  ('googlemail.com'),
  ('guerrillamail.com'),
  ('guerrillamail.net'),
  ('guerrillamail.org'),
  ('hanmail.net'),
  ('hey.com'),
  ('home.nl'),
  ('hotmail.co.uk'),
  ('hotmail.com'),
  ('hotmail.com.br'),
  ('hotmail.de'),
  ('hotmail.es'),
  ('hotmail.fr'),
  ('hotmail.it'),
  ('hushmail.com'),
  ('i.ua'),
  ('icloud.com'),
  ('inbox.lv'),
  ('inbox.ru'),
  ('interia.pl'),
  ('juno.com'),
  ('kakao.com'),
  ('laposte.net'),
  ('libero.it'),
  ('list.ru'),
  ('live.co.uk'),
  ('live.com'),
  ('live.fr'),
  ('live.nl'),
  ('mac.com'),
  ('mail.com'),
  ('mail.ee'),
  ('mail.ru'),
  ('mailbox.org'),
  ('maildrop.cc'),
  ('mailinator.com'),
  ('me.com'),
  ('mohmal.com'),
  ('msn.com'),
  ('mweb.co.za'),
  ('myyahoo.com'),
  ('naver.com'),
  ('netcourrier.com'),
  ('netscape.net'),
  ('netzero.net'),
  ('o2.pl'),
  ('onet.pl'),
  ('orange.fr'),
  ('outlook.com'),
  ('outlook.de'),
  ('outlook.es'),
  ('outlook.fr'),
  ('passmail.net'),
  ('pm.me'),
  ('posteo.de'),
  ('privaterelay.appleid.com'),
  ('proton.me'),
  ('protonmail.ch'),
  ('protonmail.com'),
  ('qq.com'),
  ('rambler.ru'),
  ('rediffmail.com'),
  ('rocketmail.com'),
  ('runbox.com'),
  ('sbcglobal.net'),
  ('seznam.cz'),
  ('sfr.fr'),
  ('sharklasers.com'),
  ('sina.com'),
  ('sky.com'),
  ('skynet.be'),
  ('t-online.de'),
  ('telkomsa.net'),
  ('temp-mail.org'),
  ('tempmail.com'),
  ('terra.com.br'),
  ('throwawaymail.com'),
  ('tiscali.it'),
  ('trashmail.com'),
  ('tuta.com'),
  ('tuta.io'),
  ('tutanota.com'),
  ('tutanota.de'),
  ('ukr.net'),
  ('uol.com.br'),
  ('verizon.net'),
  ('virgilio.it'),
  ('virginmedia.com'),
  ('wanadoo.fr'),
  ('web.de'),
  ('wp.pl'),
  ('yahoo.ca'),
  ('yahoo.co.in'),
  ('yahoo.co.jp'),
  ('yahoo.co.uk'),
  ('yahoo.com'),
  ('yahoo.com.au'),
  ('yahoo.com.br'),
  ('yahoo.com.mx'),
  ('yahoo.de'),
  ('yahoo.es'),
  ('yahoo.fr'),
  ('yahoo.in'),
  ('yahoo.it'),
  ('yandex.com'),
  ('yandex.ru'),
  ('yeah.net'),
  ('ymail.com'),
  ('yopmail.com'),
  ('ziggo.nl'),
  ('zoho.com'),
  ('zohomail.com');
--> statement-breakpoint
CREATE FUNCTION directory.claim_domain(p_domain text, p_org uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_holder uuid;
  v_attempt integer;
BEGIN
  IF p_domain IS NULL OR p_org IS NULL THEN
    RAISE EXCEPTION 'a claim names a domain and an organisation'
      USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM directory.blocked_domains b
             WHERE b.domain = p_domain) THEN
    RAISE EXCEPTION 'a blocked domain is never claimed'
      USING ERRCODE = 'P6002';
  END IF;
  FOR v_attempt IN 1..3 LOOP
    INSERT INTO directory.org_email_domains (domain, org_id, verified_at)
      VALUES (p_domain, p_org, transaction_timestamp())
      ON CONFLICT (domain) DO NOTHING;
    IF FOUND THEN
      RETURN 'claimed';
    END IF;
    SELECT d.org_id INTO v_holder
      FROM directory.org_email_domains d WHERE d.domain = p_domain;
    IF FOUND THEN
      IF v_holder = p_org THEN
        RETURN 'already_yours';
      END IF;
      RETURN 'held_elsewhere';
    END IF;
  END LOOP;
  RAISE EXCEPTION 'the domain claim did not settle'
    USING ERRCODE = '40001';
END
$$;
--> statement-breakpoint
CREATE FUNCTION directory.release_domain(p_domain text, p_org uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_domain IS NULL OR p_org IS NULL THEN
    RAISE EXCEPTION 'a release names a domain and an organisation'
      USING ERRCODE = '22023';
  END IF;
  DELETE FROM directory.org_email_domains d
    WHERE d.domain = p_domain AND d.org_id = p_org;
  IF FOUND THEN
    RETURN 'released';
  END IF;
  RETURN 'not_held';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION directory.claim_domain(text, uuid) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION directory.release_domain(text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA directory TO directory_domain_writer;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION directory.claim_domain(text, uuid),
  directory.release_domain(text, uuid) TO directory_domain_writer;
