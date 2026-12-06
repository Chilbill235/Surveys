-- 061: correct the wager-level calculation.
--
-- The first version of 060 added one to the number of thresholds already reached. Level 1
-- has a threshold of $0, so the count of reached thresholds is already the level; adding one
-- put every account one VIP level ahead of its wagering. This recomputes from the same
-- thresholds and keeps accounts that have genuinely reached level 100 at the top.

BEGIN;

UPDATE users u
   SET level = LEAST(100, GREATEST(1, (
       SELECT COUNT(*)
         FROM level_thresholds lt
        WHERE lt.xp_required <= u.total_wagered
   )));

COMMIT;
