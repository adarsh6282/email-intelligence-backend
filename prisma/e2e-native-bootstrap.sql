DO $$
BEGIN
    IF current_database() <> 'postgres' OR current_setting('server_version_num')::int / 10000 <> 17 THEN
        RAISE EXCEPTION 'Use the PostgreSQL 17 postgres maintenance database';
    END IF;
    IF NOT EXISTS (SELECT FROM pg_available_extensions WHERE name = 'vector') THEN
        RAISE EXCEPTION 'pgvector must be installed on the PostgreSQL 17 server';
    END IF;
END
$$;

SELECT pg_advisory_lock(hashtext('email_intelligence_e2e bootstrap'));

DO $$
BEGIN
    IF EXISTS (
        SELECT FROM pg_roles r WHERE r.rolname = 'email_e2e' AND (
            shobj_description(r.oid, 'pg_authid') IS DISTINCT FROM 'Email-to-Answer native E2E role'
            OR NOT r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
            OR EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid)
        )
    ) THEN
        RAISE EXCEPTION 'The email_e2e role already exists and is not the dedicated E2E role';
    END IF;
    IF EXISTS (
        SELECT FROM pg_database WHERE datname = 'email_intelligence_e2e'
          AND pg_get_userbyid(datdba) <> 'email_e2e'
    ) THEN
        RAISE EXCEPTION 'The email_intelligence_e2e database has an unexpected owner';
    END IF;
END
$$;

\getenv e2e_password EMAIL_E2E_BOOTSTRAP_PASSWORD
BEGIN;
SELECT format('CREATE ROLE email_e2e LOGIN NOINHERIT PASSWORD %L', :'e2e_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'email_e2e')
\gexec
COMMENT ON ROLE email_e2e IS 'Email-to-Answer native E2E role';
COMMIT;

SELECT 'CREATE DATABASE email_intelligence_e2e OWNER email_e2e TEMPLATE template0'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'email_intelligence_e2e')
\gexec
REVOKE ALL ON DATABASE email_intelligence_e2e FROM PUBLIC;
\connect email_intelligence_e2e
DO $$
BEGIN
    IF current_database() <> 'email_intelligence_e2e' THEN
        RAISE EXCEPTION 'Incorrect database for enabling pgvector';
    END IF;
END
$$;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
