-- Invariant 2 enforced by the database itself: no seat beyond a centre-shift's
-- capacity, no seat in a cancelled shift, and accessibility seats on the ground floor.
-- Together with UNIQUE(centre_shift_id, seat_no) and PRIMARY KEY(candidate_id), a
-- centre-shift can never hold more candidates than seats, whatever the application code does.
CREATE OR REPLACE FUNCTION check_seat() RETURNS trigger AS $$
DECLARE cs record;
BEGIN
  SELECT capacity, ground_floor, cancelled INTO cs FROM centre_shifts WHERE id = NEW.centre_shift_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown centre shift %', NEW.centre_shift_id; END IF;
  IF cs.cancelled THEN RAISE EXCEPTION 'centre shift % is cancelled', NEW.centre_shift_id; END IF;
  IF NEW.seat_no < 1 OR NEW.seat_no > cs.capacity THEN
    RAISE EXCEPTION 'seat % exceeds capacity % of %', NEW.seat_no, cs.capacity, NEW.centre_shift_id;
  END IF;
  IF NEW.ground_floor AND NEW.seat_no > cs.ground_floor THEN
    RAISE EXCEPTION 'seat % of % is not a ground-floor seat', NEW.seat_no, NEW.centre_shift_id;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER allocations_seat_check BEFORE INSERT OR UPDATE ON allocations
  FOR EACH ROW EXECUTE FUNCTION check_seat();
--> statement-breakpoint
-- Capacity can never be lowered below a seat number already in use.
CREATE OR REPLACE FUNCTION check_capacity_change() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM allocations WHERE centre_shift_id = NEW.id AND seat_no > NEW.capacity) THEN
    RAISE EXCEPTION 'capacity % of % is below seats already allocated', NEW.capacity, NEW.id;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER centre_shifts_capacity_check BEFORE UPDATE OF capacity ON centre_shifts
  FOR EACH ROW EXECUTE FUNCTION check_capacity_change();
