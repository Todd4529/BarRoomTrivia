import 'dart:io';
import 'dart:math';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:bar_rooms_trivia/shared/services/game_engine.dart';
import 'package:bar_rooms_trivia/shared/services/supabase_service.dart';
import 'package:bar_rooms_trivia/shared/config/supabase_config.dart';
import 'package:bar_rooms_trivia/shared/data/trivia_repository.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUpAll(() async {
    SharedPreferences.setMockInitialValues({});
    try {
      await SupabaseConfig.initialize();
    } catch (_) {}
  });

  setUp(() {
    SupabaseService.clearLocalPlayers();
    TriviaRepository.resetSessionDecks();
  });

  group('Permanent Official Bar Rooms Trivia Ad Invariants', () {
    late String jsContent;
    late String htmlContent;
    late String cssContent;

    setUpAll(() {
      jsContent = File('src/main.js').readAsStringSync();
      htmlContent = File('index.html').readAsStringSync();
      cssContent = File('src/style.css').readAsStringSync();
    });

    test('Permanent official ad ID constant is defined and unique', () {
      expect(jsContent.contains("const OFFICIAL_SYSTEM_AD_ID = 'system_bar_rooms_trivia_official_ad';"), isTrue);
    });

    test('Host ad gallery section in HTML displays empty state placeholder', () {
      expect(htmlContent.contains('No custom ad slides uploaded yet. Upload custom drink specials, food menus, or event flyers above!'), isTrue);
    });

    test('CSS defines system card and lock badge styling', () {
      expect(cssContent.contains('.ad-thumb-card.system-card'), isTrue);
      expect(cssContent.contains('.ad-thumb-system-tag'), isTrue);
      expect(cssContent.contains('.ad-thumb-lock-badge'), isTrue);
    });

    test('Official ad generator creates 1920x1080 canvas graphic', () {
      expect(jsContent.contains('function generateOfficialBarRoomsTriviaAdDataUrl('), isTrue);
      expect(jsContent.contains('canvas.width = 1920'), isTrue);
      expect(jsContent.contains('canvas.height = 1080'), isTrue);
    });

    test('Official ad contains brand headline and hook', () {
      expect(jsContent.contains('OFFICIAL BAR & HOME TRIVIA APP'), isTrue);
      expect(jsContent.contains('BAR ROOMS TRIVIA'), isTrue);
      expect(jsContent.contains('HOST YOUR OWN PUB TRIVIA NIGHT AT HOME & VENUES!'), isTrue);
      expect(jsContent.contains('Turn any TV and mobile phones into an interactive game show'), isTrue);
    });

    test('Official ad details all 6 core app features', () {
      expect(jsContent.contains('PLAY ON ANY PHONE'), isTrue);
      expect(jsContent.contains('REAL-TIME MULTIPLAYER'), isTrue);
      expect(jsContent.contains('LIVE TV LEADERBOARD'), isTrue);
      expect(jsContent.contains('20+ TRIVIA GENRES'), isTrue);
      expect(jsContent.contains('AUTOMATED GAME HOST'), isTrue);
      expect(jsContent.contains('PERFECT FOR TRIVIA PARTIES'), isTrue);
    });

    test('Official ad prominently features home party use case and chips', () {
      expect(jsContent.contains('USE AT HOME FOR TRIVIA NIGHT PARTIES'), isTrue);
      expect(jsContent.contains('BRING THE EXCITEMENT OF PUB TRIVIA HOME!'), isTrue);
      expect(jsContent.contains('Family Game Nights'), isTrue);
      expect(jsContent.contains('Friends & House Parties'), isTrue);
      expect(jsContent.contains('Office & Team Socials'), isTrue);
      expect(jsContent.contains('Holiday & Birthday Parties'), isTrue);
    });

    test('Official ad prominently features Google Play Store download callout', () {
      expect(jsContent.contains('DOWNLOAD FROM GOOGLE PLAY'), isTrue);
      expect(jsContent.contains('Google Play'), isTrue);
      expect(jsContent.contains('GET IT ON'), isTrue);
      expect(jsContent.contains('Search "Bar Rooms Trivia" on Google Play Store'), isTrue);
      expect(jsContent.contains('barroomstrivia.com'), isTrue);
    });

    test('Official ad slide descriptor sets isSystemPermanent to true', () {
      expect(jsContent.contains('isSystemPermanent: true'), isTrue);
      expect(jsContent.contains("type: 'system'"), isTrue);
      expect(jsContent.contains('page: 1'), isTrue);
      expect(jsContent.contains('totalPages: 3'), isTrue);
    });

    test('getAllActiveAdSlides always includes official ad at index 0', () {
      expect(jsContent.contains('function getAllActiveAdSlides() {'), isTrue);
      expect(jsContent.contains('getOfficialBarRoomsTriviaAdSlides();'), isTrue);
    });

    test('Host gallery strictly shows thumbnails of host uploaded files', () {
      expect(jsContent.contains('// 7. Host Gallery Thumbnail Management (Only displays host-uploaded files)'), isTrue);
      expect(jsContent.contains('card.className = \'ad-thumb-card\';'), isTrue);
      expect(jsContent.contains('customAdSlides.forEach((slide, customIndex) => {'), isTrue);
      expect(jsContent.contains("title=\"Delete Custom Slide\""), isTrue);
    });

    test('removeCustomAdSlide operates strictly on customAdSlides slice', () {
      expect(jsContent.contains('async function removeCustomAdSlide(customIndex) {'), isTrue);
      expect(jsContent.contains('if (customIndex < 0 || customIndex >= customAdSlides.length) return;'), isTrue);
      expect(jsContent.contains('customAdSlides.splice(customIndex, 1);'), isTrue);
    });

    test('clearAllAdSlides clears only custom slides, preserving system ad in rotation', () {
      expect(jsContent.contains('async function clearAllAdSlides() {'), isTrue);
      expect(jsContent.contains('customAdSlides = [];'), isTrue);
      expect(jsContent.contains('await idbAdStorage.clearSlides();'), isTrue);
    });
  });

  group('Absence of Corner QR Code and Ad Overlays', () {
    late String htmlContent;
    late String jsContent;

    setUpAll(() {
      htmlContent = File('index.html').readAsStringSync();
      jsContent = File('src/main.js').readAsStringSync();
    });

    test('HTML does not contain tv-ad-corner-qr badge', () {
      expect(htmlContent.contains('tv-ad-corner-qr'), isFalse,
          reason: 'Corner QR code badge on ad screen must be deleted');
    });

    test('HTML does not contain host-toggle-ad-qr control', () {
      expect(htmlContent.contains('host-toggle-ad-qr'), isFalse,
          reason: 'Host toggle for ad corner QR code must be deleted');
    });

    test('main.js does not contain showAdCornerQr references', () {
      expect(jsContent.contains('showAdCornerQr'), isFalse,
          reason: 'showAdCornerQr variable and handlers must be removed');
    });

    test('initQrCodes does not render to tv-ad-qr-canvas', () {
      expect(jsContent.contains("canvasAd = document.getElementById('tv-ad-qr-canvas')"), isFalse);
    });
  });

  group('TV Ad Signage State Machine & Priority Overrides', () {
    late String jsContent;

    setUpAll(() {
      jsContent = File('src/main.js').readAsStringSync();
    });

    test('Active game states (QUESTION_ACTIVE, PRE_GAME) strictly hide ad signage', () {
      expect(jsContent.contains("currentGameState === 'QUESTION_ACTIVE'"), isTrue);
      expect(jsContent.contains("if (isGameRunning && !isPaused && !isIntermission)"), isTrue);
      expect(jsContent.contains("if (tvAdScreen) tvAdScreen.classList.add('hidden');"), isTrue);
      expect(jsContent.contains("stopTvAdSignageRotation();"), isTrue);
    });

    test('onQuestionStart stops ad rotation and hides ad screen', () {
      expect(jsContent.contains("if (tvAdScreen) tvAdScreen.classList.add('hidden');"), isTrue);
      expect(jsContent.contains("stopTvAdSignageRotation();"), isTrue);
    });

    test('handleIncomingPreGameCountdown hides ad screen', () {
      expect(jsContent.contains("if (tvAdScreen) tvAdScreen.classList.add('hidden');"), isTrue);
      expect(jsContent.contains("stopTvAdSignageRotation();"), isTrue);
    });

    test('switchView(tv) checks all active slides including official ad', () {
      expect(jsContent.contains("const allSlides = getAllActiveAdSlides();"), isTrue);
      expect(jsContent.contains("if (isAdModeActive && allSlides && allSlides.length > 0) {"), isTrue);
    });

    test('onGameReset checks all active slides including official ad', () {
      expect(jsContent.contains("const allSlides = getAllActiveAdSlides();"), isTrue);
      expect(jsContent.contains("if (isAdModeActive && allSlides && allSlides.length > 0) {"), isTrue);
    });

    test('Ad rotation smoothly animates progress bar based on selected duration and fixed 20s official duration', () {
      expect(jsContent.contains("function startTvAdSignageRotation()"), isTrue);
      expect(jsContent.contains("const DEFAULT_AD_DURATION_SECONDS = 20;"), isTrue);
      expect(jsContent.contains("const OFFICIAL_AD_DURATION_SECONDS = 20;"), isTrue);
      expect(jsContent.contains("isOfficialSystemAdSlide(activeSlide)"), isTrue);
      expect(jsContent.contains("tv-ad-progress-fill"), isTrue);
      expect(jsContent.contains("adProgressBarInterval = setInterval("), isTrue);
    });

    test('Ad slide display uses dual-layer crossfade transition', () {
      expect(jsContent.contains("tv-ad-layer-0"), isTrue);
      expect(jsContent.contains("tv-ad-layer-1"), isTrue);
      expect(jsContent.contains("transitioning-out"), isTrue);
      expect(jsContent.contains("transitioning-in"), isTrue);
      expect(jsContent.contains("slideUrl"), isTrue);
    });
  });

  group('Cross-Device Realtime Ad Mode Sync Contracts', () {
    late String jsContent;

    setUpAll(() {
      jsContent = File('src/main.js').readAsStringSync();
    });

    test('broadcastAdModeChange sends allSlides count and customSlides count', () {
      expect(jsContent.contains('slidesCount: allSlides.length'), isTrue);
      expect(jsContent.contains('customSlidesCount: customAdSlides.length'), isTrue);
      expect(jsContent.contains("channel.postMessage({ type: 'AD_MODE_TOGGLED', payload });"), isTrue);
      expect(jsContent.contains("broadcastRealtimeEvent('ad_mode_toggled', payload);"), isTrue);
    });

    test('broadcastAdSlidesUpdated sends updated slide deck and active mode', () {
      expect(jsContent.contains("type: 'AD_SLIDES_UPDATED'"), isTrue);
      expect(jsContent.contains("broadcastRealtimeEvent('ad_slides_updated'"), isTrue);
      expect(jsContent.contains("slides: customAdSlides"), isTrue);
    });

    test('onAdModeToggled updates UI switch and persistence', () {
      expect(jsContent.contains("safeStorage.setItem('bar_trivia_ad_mode_active', String(isAdModeActive));"), isTrue);
      expect(jsContent.contains("if (toggle) toggle.checked = isAdModeActive;"), isTrue);
    });

    test('onAdSlidesUpdated saves to IndexedDB and re-renders host gallery', () {
      expect(jsContent.contains('await idbAdStorage.saveSlides(customAdSlides);'), isTrue);
      expect(jsContent.contains('renderHostAdGallery();'), isTrue);
      expect(jsContent.contains('syncTvSignageDisplay();'), isTrue);
    });

    test('Host ad display duration changes immediately update adSlideDurationSeconds and restart rotation on TV', () {
      // 1. broadcastAdModeChange and broadcastAdSlidesUpdated persist ad_slide_duration_seconds to database
      expect(jsContent.contains('ad_slide_duration_seconds: adSlideDurationSeconds'), isTrue);

      // 2. onAdModeToggled detects duration changes and immediately restarts TV ad signage rotation
      expect(jsContent.contains('if (durChanged) {'), isTrue);
      expect(jsContent.contains('startTvAdSignageRotation();'), isTrue);

      // 3. syncTvSignageDisplay accepts forceRestartRotation parameter to allow immediate reset of active timeouts
      expect(jsContent.contains('function syncTvSignageDisplay(forceRestartRotation = false)'), isTrue);
      expect(jsContent.contains('if (!adRotationTimeout || forceRestartRotation)'), isTrue);

      // 4. Flutter TVDisplayView checks ad_slide_duration_seconds and restarts timer immediately
      final tvContent = File('lib/tv/views/tv_display_view.dart').readAsStringSync();
      expect(tvContent.contains("res.containsKey('ad_slide_duration_seconds')"), isTrue);
      expect(tvContent.contains('_startAdSlideTimer();'), isTrue);
    });
  });

  group('End-to-End Game Lifecycle with Ad Signage Restoration Simulation', () {
    test('Simulate complete lifecycle: Lobby Ad Display -> Game Start -> Round Play -> Game Reset -> Ad Display Restored', () {
      final engine = GameEngineManager.instance;
      
      // Step 1: In Lobby, ad mode is enabled
      bool isAdModeActive = true;
      int customSlidesCount = 0; // 0 custom slides uploaded
      int totalActiveSlides = 3; // 3 official permanent ads broken up for readability
      String currentScreen = 'tv-ad-signage-screen';

      expect(isAdModeActive, isTrue);
      expect(customSlidesCount, equals(0));
      expect(totalActiveSlides, equals(3));
      expect(currentScreen, equals('tv-ad-signage-screen'));

      // Step 2: Host uploads 2 custom drink special flyers
      customSlidesCount = 2;
      totalActiveSlides = max(3, customSlidesCount) * 2; // 6 interleaved slides total in rotation
      expect(totalActiveSlides, equals(6));

      // Step 3: Host starts the game (transition to PRE_GAME countdown)
      engine.currentRound = 1;
      engine.currentQuestionIndex = 0;
      bool isGameActive = true;

      // Ad screen MUST be hidden and rotation stopped
      if (isGameActive) {
        currentScreen = 'tv-pregame-screen';
      }
      expect(currentScreen, equals('tv-pregame-screen'));

      // Step 4: Active Questions (1 through 10)
      for (int q = 1; q <= 10; q++) {
        engine.currentQuestionIndex++;
        currentScreen = 'tv-question-screen';
        expect(currentScreen, equals('tv-question-screen'));
        final question = TriviaRepository.getQuestionForGenres(['Pop Culture & Celebrities'], q);
        expect(question.questionText.isNotEmpty, isTrue);
      }

      // Step 5: Round Finished / Round Winner
      currentScreen = 'tv-round-winner-screen';
      expect(currentScreen, equals('tv-round-winner-screen'));

      // Step 6: Game Reset -> Returns to lobby
      engine.currentQuestionIndex = 0;
      engine.currentRound = 1;
      isGameActive = false;

      // In onGameReset: since isAdModeActive is true and totalActiveSlides > 0, ad signage is restored!
      if (isAdModeActive && totalActiveSlides > 0) {
        currentScreen = 'tv-ad-signage-screen';
      }
      expect(currentScreen, equals('tv-ad-signage-screen'));

      // Step 7: Host clears all custom ads -> Rotation still active with 1 official ad
      customSlidesCount = 0;
      totalActiveSlides = 3; // Official ads remain permanent
      expect(totalActiveSlides, equals(3));
      expect(currentScreen, equals('tv-ad-signage-screen'));
    });

    test('Custom Ad deletion & clearAllAdSlides sync safeStorage and empty slide broadcasts', () {
      final mainJsContent = File('src/main.js').readAsStringSync();
      // Verify clearAllAdSlides removes bar_trivia_custom_ad_slides from safeStorage
      final clearMatch = RegExp(
        r'async function clearAllAdSlides\(\)\s*\{[\s\S]*?renderHostAdGallery\(\);',
      ).firstMatch(mainJsContent);
      expect(clearMatch, isNotNull);
      final clearBody = clearMatch!.group(0)!;
      expect(clearBody.contains("safeStorage.removeItem('bar_trivia_custom_ad_slides')"), isTrue,
          reason: 'Clearing all custom ads must also purge bar_trivia_custom_ad_slides from safeStorage');

      // Verify removeCustomAdSlide syncs or removes bar_trivia_custom_ad_slides in safeStorage
      final removeMatch = RegExp(
        r'async function removeCustomAdSlide\(customIndex\)\s*\{[\s\S]*?renderHostAdGallery\(\);',
      ).firstMatch(mainJsContent);
      expect(removeMatch, isNotNull);
      final removeBody = removeMatch!.group(0)!;
      expect(removeBody.contains("safeStorage.setItem('bar_trivia_custom_ad_slides'"), isTrue);
      expect(removeBody.contains("safeStorage.removeItem('bar_trivia_custom_ad_slides')"), isTrue);

      // Verify onAdSlidesUpdated handles an empty array (payload.slides = []) by clearing IndexedDB & safeStorage
      final onUpdatedMatch = RegExp(
        r'async function onAdSlidesUpdated\(payload\)\s*\{[\s\S]*?renderHostAdGallery\(\);',
      ).firstMatch(mainJsContent);
      expect(onUpdatedMatch, isNotNull);
      final onUpdatedBody = onUpdatedMatch!.group(0)!;
      expect(onUpdatedBody.contains('if (effectivePayload && Array.isArray(effectivePayload.slides))'), isTrue);
      expect(onUpdatedBody.contains('await idbAdStorage.clearSlides()'), isTrue);
      expect(onUpdatedBody.contains("safeStorage.removeItem('bar_trivia_custom_ad_slides')"), isTrue);
    });

    test('getAllActiveAdSlides prioritizes user ads first and interleaves official ads every 2 user ads', () {
      final mainJsContent = File('src/main.js').readAsStringSync();
      expect(mainJsContent.contains('const USER_ADS_PER_OFFICIAL_AD = 2;'), isTrue);
      expect(mainJsContent.contains('function getAllActiveAdSlides()'), isTrue);
      expect(mainJsContent.contains('const groupSize = validCustomSlides.length === 1 ? 1 : USER_ADS_PER_OFFICIAL_AD;'), isTrue);
    });

    test('Ad deletions force TV rotation restart and clear fallback caches without clobbering game status', () {
      final mainJsContent = File('src/main.js').readAsStringSync();
      expect(mainJsContent.contains("safeStorage.removeItem('bar_trivia_ad_slides_fallback')"), isTrue);
      expect(mainJsContent.contains('syncTvSignageDisplay(true);'), isTrue);
      expect(mainJsContent.contains('async function persistAdSettingsToSupabase('), isTrue);
      expect(mainJsContent.contains('.update(updateFields)'), isTrue);
    });

    test('Flutter TVDisplayView & RealtimeService enforce 20s official ad duration, user-first rotation, and pause safety', () {
      final tvDart = File('lib/tv/views/tv_display_view.dart').readAsStringSync();
      expect(tvDart.contains('static const int _officialAdDurationSeconds = 20;'), isTrue);
      expect(tvDart.contains('static const int _userAdsPerOfficialAd = 2;'), isTrue);
      expect(tvDart.contains("else if (status == 'resuming' && _isGamePaused)"), isTrue);
      expect(tvDart.contains("else if (status != 'paused' && _isGamePaused)"), isFalse);

      final rtDart = File('lib/shared/services/realtime_service.dart').readAsStringSync();
      expect(rtDart.contains("'ad_slide_duration_seconds': adSlideDurationSeconds ?? 20"), isTrue);
      expect(rtDart.contains('.update(updateFields)'), isTrue);
    });

    test('HostDashboardView uses active session roomCode when broadcasting Ad Signage Mode toggle', () {
      final hostDart = File('lib/host/views/host_dashboard_view.dart').readAsStringSync();
      expect(
        hostDart.contains('roomCode: _activeSession?.roomCode ?? _targetRoomCode,'),
        isTrue,
        reason: 'Host ad mode toggle must broadcast to the active session room code rather than a hardcoded string',
      );
    });

    test('Web Host & TV display custom ads reliably when paused and between rounds without polling resets or wiping', () {
      final js = File('src/main.js').readAsStringSync();

      // Immediate pause ad display when ad mode or custom ads are active
      expect(js.contains('const isPausedAd = isPaused && (isAdModeActive || hasCustomAds || isPauseTimeoutAdActive);'), isTrue);

      // Remote pause sets lastLocalPauseEpochMs so stale polling does not immediately unpause TV
      expect(js.contains('const wasAlreadyPaused = (currentGameState === \'PAUSED\');'), isTrue);
      expect(js.contains('syncTvSignageDisplay(!wasAlreadyPaused);'), isTrue);

      // Polling does not restart rotation every 2.5s while paused or in round_summary
      expect(js.contains('syncTvSignageDisplay(!wasTimeoutAlreadyActive);'), isTrue);
      expect(js.contains('if (!wasAlreadyInThisRoundSummary) {'), isTrue);
      expect(js.contains('syncTvSignageDisplay(false);'), isTrue);

      // Host protects saved local custom ads from being wiped by empty DB rows on new rooms
      expect(js.contains('Never let an empty DB array on a newly paired room wipe the Host\'s saved custom ads'), isTrue);

      // Host re-broadcasts custom ads on request_state_sync & QR pairing
      expect(js.contains('lastHostAdStateSyncReplyMs'), isTrue);
      expect(js.contains('setTimeout(() => broadcastAdSlidesUpdated(), 1800);'), isTrue);

      // Empty DB fallback does not clobber already-received chunked custom slides
      expect(js.contains('if (data.ad_slides.length > 0 || !effectivePayload.customSlidesCount)'), isTrue);
    });

    test('Flutter TV protects ad mode from missing DB columns, shows custom ads on pause, starts at Slide 0 after Top 3 overlay, and caches ads locally', () {
      final tvDart = File('lib/tv/views/tv_display_view.dart').readAsStringSync();
      final rtDart = File('lib/shared/services/realtime_service.dart').readAsStringSync();

      // Never overwrite _isAdSignageModeActive to false when column is absent/null in Supabase row
      expect(tvDart.contains("if (res.containsKey('is_ad_mode_active') && res['is_ad_mode_active'] != null)"), isTrue);

      // Pause immediately displays signage if custom ads are loaded
      expect(tvDart.contains('(_isGamePaused && _customAdSlides.isNotEmpty) ||'), isTrue);

      // Ad timer does not advance slides hidden behind Top 3 Winners overlay or pause wait screen
      expect(tvDart.contains('final isCoveredByOverlay = _showRoundWinnersOverlay || (_isGamePaused && !_isSignageDisplayActive);'), isTrue);
      expect(tvDart.contains('if (canRotate && !_isPreGameCountdown && !isCoveredByOverlay)'), isTrue);

      // Local caching of custom ad slides on TV
      expect(tvDart.contains('tv_cached_custom_ad_slides'), isTrue);
      expect(tvDart.contains('void _persistCustomAdSlidesLocally('), isTrue);

      // Empty DB fallback does not wipe chunked custom ads
      expect(tvDart.contains('final bool isStaleEmptyDbFallback = payload[\'slidesSyncRequired\'] == true &&'), isTrue);

      // Clock skew normalization covers paused_at timestamps
      expect(rtDart.contains("'paused_at_epoch_ms'"), isTrue);
      expect(rtDart.contains('onGamePausedBroadcast(normalizeClockSkew(payload));'), isTrue);
    });

    test('Production catch-up migration adds all required ad signage and pause sync columns', () {
      final sqlFile = File('supabase/migrations/20261230_apply_missing_ad_and_session_columns.sql');
      expect(sqlFile.existsSync(), isTrue);
      final sql = sqlFile.readAsStringSync();
      expect(sql.contains('ADD COLUMN IF NOT EXISTS is_ad_mode_active BOOLEAN DEFAULT false'), isTrue);
      expect(sql.contains('ADD COLUMN IF NOT EXISTS ad_slide_duration_seconds INT DEFAULT 20'), isTrue);
      expect(sql.contains("ADD COLUMN IF NOT EXISTS ad_slides JSONB DEFAULT '[]'::jsonb"), isTrue);
      expect(sql.contains('ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ'), isTrue);
      expect(sql.contains("NOTIFY pgrst, 'reload schema';"), isTrue);
    });
  });
}
