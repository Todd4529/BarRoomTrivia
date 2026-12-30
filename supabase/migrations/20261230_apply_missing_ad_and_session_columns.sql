-- Combined Idempotent Catch-Up Migration for Bar Rooms Trivia Production DB
-- Run this once in the Supabase SQL Editor for project tzdikvbvdvgjaiznqkcd.
-- Safe to re-run: all column, index, and policy changes are idempotent.

-- 1. Add missing Ad Signage, Pause, Inter-Round, and Live Game Sync columns to public.game_sessions
ALTER TABLE public.game_sessions
    ADD COLUMN IF NOT EXISTS is_ad_mode_active BOOLEAN DEFAULT false,
    ADD COLUMN IF NOT EXISTS ad_slide_duration_seconds INT DEFAULT 20,
    ADD COLUMN IF NOT EXISTS ad_slides JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS current_question_index INT DEFAULT 0,
    ADD COLUMN IF NOT EXISTS current_round INT DEFAULT 1,
    ADD COLUMN IF NOT EXISTS round_number INT DEFAULT 1,
    ADD COLUMN IF NOT EXISTS timer_state TEXT DEFAULT 'idle',
    ADD COLUMN IF NOT EXISTS game_play_mode TEXT DEFAULT 'Auto',
    ADD COLUMN IF NOT EXISTS genre TEXT,
    ADD COLUMN IF NOT EXISTS category TEXT,
    ADD COLUMN IF NOT EXISTS difficulty TEXT,
    ADD COLUMN IF NOT EXISTS question_text TEXT,
    ADD COLUMN IF NOT EXISTS options JSONB,
    ADD COLUMN IF NOT EXISTS correct_index INT,
    ADD COLUMN IF NOT EXISTS question_data JSONB,
    ADD COLUMN IF NOT EXISTS current_question_data JSONB,
    ADD COLUMN IF NOT EXISTS duration_seconds INT DEFAULT 20,
    ADD COLUMN IF NOT EXISTS remaining_question_seconds INT DEFAULT 20,
    ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS round_ends_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS timer_ends_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS is_sound_effects_enabled BOOLEAN DEFAULT false,
    ADD COLUMN IF NOT EXISTS leaderboard_cleared_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS inter_round_duration INT DEFAULT 120,
    ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- 2. Add missing updated_at column to public.players
ALTER TABLE public.players
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- 3. Indexes for room lookup, host session fallback polling, RLS performance, and player tracking
CREATE UNIQUE INDEX IF NOT EXISTS game_sessions_room_code_idx
    ON public.game_sessions (room_code);

CREATE INDEX IF NOT EXISTS game_sessions_host_id_updated_at_idx
    ON public.game_sessions (host_id, updated_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS players_room_code_nickname_lower_idx
    ON public.players (room_code, LOWER(nickname));

-- 4. Ensure RLS is enabled on exposed tables
ALTER TABLE public.game_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.players ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;

-- 5. Harden subscriptions RLS (prevent client-side self-upgrades)
DROP POLICY IF EXISTS "Hosts can update their own subscriptions" ON public.subscriptions;

-- 6. Remove open anonymous INSERT on public.questions if present
DROP POLICY IF EXISTS "Allow automated weekly ingestion inserts" ON public.questions;
DROP POLICY IF EXISTS "Anyone can insert questions" ON public.questions;

-- 7. Clean, optimized game_sessions RLS policies (using cached (select auth.uid()) & explicit roles)
DROP POLICY IF EXISTS "Anyone can view active game sessions" ON public.game_sessions;
DROP POLICY IF EXISTS "Hosts can create game sessions" ON public.game_sessions;
DROP POLICY IF EXISTS "Hosts can update their game sessions" ON public.game_sessions;
DROP POLICY IF EXISTS "Anyone can manage active game sessions" ON public.game_sessions;
DROP POLICY IF EXISTS "Anyone can insert game sessions" ON public.game_sessions;
DROP POLICY IF EXISTS "Anyone can update active game sessions" ON public.game_sessions;
DROP POLICY IF EXISTS "Authenticated or anon can insert valid game sessions" ON public.game_sessions;
DROP POLICY IF EXISTS "Session host or unclaimed room can update game sessions" ON public.game_sessions;

CREATE POLICY "Anyone can view active game sessions"
    ON public.game_sessions FOR SELECT
    TO anon, authenticated
    USING (true);

CREATE POLICY "Authenticated or anon can insert valid game sessions"
    ON public.game_sessions FOR INSERT
    TO anon, authenticated
    WITH CHECK (
        room_code IS NOT NULL
        AND length(trim(room_code)) BETWEEN 3 AND 16
        AND (host_id IS NULL OR host_id = (select auth.uid()))
    );

CREATE POLICY "Session host or unclaimed room can update game sessions"
    ON public.game_sessions FOR UPDATE
    TO anon, authenticated
    USING (host_id IS NULL OR host_id = (select auth.uid()))
    WITH CHECK (host_id IS NULL OR host_id = (select auth.uid()));

-- 8. Clean, optimized players RLS policies
DROP POLICY IF EXISTS "Players can register themselves in a room" ON public.players;
DROP POLICY IF EXISTS "Players can update their status" ON public.players;
DROP POLICY IF EXISTS "Anyone can delete room players" ON public.players;
DROP POLICY IF EXISTS "Anyone can register room players" ON public.players;
DROP POLICY IF EXISTS "Anyone can update room players" ON public.players;
DROP POLICY IF EXISTS "Players can register in an existing room" ON public.players;
DROP POLICY IF EXISTS "Player or room host can update player record" ON public.players;
DROP POLICY IF EXISTS "Room host can delete room players" ON public.players;

CREATE POLICY "Players can register in an existing room"
    ON public.players FOR INSERT
    TO anon, authenticated
    WITH CHECK (
        room_code IS NOT NULL
        AND length(trim(nickname)) BETWEEN 1 AND 30
        AND (player_uid = (select auth.uid()))
    );

CREATE POLICY "Player or room host can update player record"
    ON public.players FOR UPDATE
    TO anon, authenticated
    USING (
        player_uid = (select auth.uid())
        OR EXISTS (
            SELECT 1 FROM public.game_sessions gs
            WHERE gs.room_code = players.room_code
              AND (gs.host_id = (select auth.uid()) OR gs.host_id IS NULL)
        )
    )
    WITH CHECK (
        player_uid = (select auth.uid())
        OR EXISTS (
            SELECT 1 FROM public.game_sessions gs
            WHERE gs.room_code = players.room_code
              AND (gs.host_id = (select auth.uid()) OR gs.host_id IS NULL)
        )
    );

CREATE POLICY "Room host can delete room players"
    ON public.players FOR DELETE
    TO anon, authenticated
    USING (
        player_uid = (select auth.uid())
        OR EXISTS (
            SELECT 1 FROM public.game_sessions gs
            WHERE gs.room_code = players.room_code
              AND (gs.host_id = (select auth.uid()) OR gs.host_id IS NULL)
        )
    );

-- 9. Refresh PostgREST schema cache immediately so new columns work right away
NOTIFY pgrst, 'reload schema';
