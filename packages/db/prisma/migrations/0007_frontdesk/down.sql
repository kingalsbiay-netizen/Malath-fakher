-- rollback 0007_frontdesk
DROP TABLE IF EXISTS stay_extensions CASCADE;
DROP TABLE IF EXISTS stays CASCADE;
DROP TABLE IF EXISTS reservation_guests CASCADE;
DROP TABLE IF EXISTS reservation_units CASCADE;
DROP TABLE IF EXISTS reservations CASCADE;
DROP TYPE IF EXISTS stay_status;
DROP TYPE IF EXISTS reservation_unit_status;
DROP TYPE IF EXISTS reservation_status;
