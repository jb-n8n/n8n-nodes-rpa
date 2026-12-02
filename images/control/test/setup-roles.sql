-- Test setup: the two database roles the service documents (migrations/0001_init.sql) and the database they use.
-- Run once as the server's superuser, with the two passwords in the environment:
--   RPA_CONTROL_OWNER_PASSWORD=... RPA_CONTROL_APP_PASSWORD=... psql -v ON_ERROR_STOP=1 -f test/setup-roles.sql
-- The owner role also has CREATEDB because the tests create and drop their own databases (the default-path test).
\set owner_password `printf %s "$RPA_CONTROL_OWNER_PASSWORD"`
\set app_password `printf %s "$RPA_CONTROL_APP_PASSWORD"`
CREATE ROLE rpa_control_owner LOGIN PASSWORD :'owner_password' NOSUPERUSER CREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE rpa_control_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE DATABASE rpa_control OWNER rpa_control_owner;
REVOKE ALL ON DATABASE rpa_control FROM PUBLIC;
GRANT CONNECT ON DATABASE rpa_control TO rpa_control_app;
\connect rpa_control
ALTER DEFAULT PRIVILEGES FOR ROLE rpa_control_owner GRANT USAGE ON SCHEMAS TO rpa_control_app;
ALTER DEFAULT PRIVILEGES FOR ROLE rpa_control_owner GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rpa_control_app;
