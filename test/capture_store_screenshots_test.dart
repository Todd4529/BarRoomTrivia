import 'dart:io';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:bar_rooms_trivia/host/views/host_dashboard_view.dart';
import 'package:bar_rooms_trivia/player/views/player_controller_view.dart';
import 'package:bar_rooms_trivia/shared/config/supabase_config.dart';
import 'package:bar_rooms_trivia/shared/services/realtime_service.dart';
import 'package:bar_rooms_trivia/shared/services/supabase_service.dart';
import 'package:bar_rooms_trivia/shared/theme/app_theme.dart';
import 'package:bar_rooms_trivia/tv/views/tv_display_view.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:shared_preferences/shared_preferences.dart';

final bool _shouldCapture =
    Platform.environment.containsKey('CAPTURE_STORE_SCREENSHOTS');

Future<void> _loadFontFile(FontLoader loader, String path) async {
  final file = File(path);
  if (await file.exists()) {
    final bytes = await file.readAsBytes();
    loader.addFont(Future.value(ByteData.view(bytes.buffer)));
  }
}

Future<void> _loadAllFonts() async {
  GoogleFonts.config.allowRuntimeFetching = false;
  const materialFontsDir =
      r'C:\src\flutter\bin\cache\artifacts\material_fonts';

  for (final family in ['Roboto', 'Outfit', 'Inter']) {
    final loader = FontLoader(family);
    await _loadFontFile(loader, '$materialFontsDir\\roboto-regular.ttf');
    await _loadFontFile(loader, '$materialFontsDir\\roboto-medium.ttf');
    await _loadFontFile(loader, '$materialFontsDir\\roboto-bold.ttf');
    await _loadFontFile(loader, '$materialFontsDir\\roboto-black.ttf');
    await loader.load();
  }

  final iconsLoader = FontLoader('MaterialIcons');
  await _loadFontFile(
      iconsLoader, '$materialFontsDir\\materialicons-regular.otf');
  await iconsLoader.load();

  final emojiLoader = FontLoader('Segoe UI Emoji');
  await _loadFontFile(emojiLoader, r'C:\Windows\Fonts\seguiemj.ttf');
  await emojiLoader.load();
}

ThemeData _buildScreenshotTheme() {
  return ThemeData(
    brightness: Brightness.dark,
    fontFamily: 'Roboto',
    scaffoldBackgroundColor: AppTheme.darkBackground,
    colorScheme: const ColorScheme.dark(
      primary: AppTheme.neonCyan,
      secondary: AppTheme.neonPink,
      surface: AppTheme.cardSurface,
    ),
    textTheme: ThemeData.dark().textTheme.apply(
      fontFamily: 'Roboto',
      fontFamilyFallback: const ['Segoe UI Emoji', 'Roboto'],
    ).copyWith(
      displayLarge: const TextStyle(
        fontFamily: 'Roboto',
        color: Colors.white,
        fontWeight: FontWeight.bold,
        fontSize: 48,
        letterSpacing: -0.5,
      ),
      displayMedium: const TextStyle(
        fontFamily: 'Roboto',
        color: Colors.white,
        fontWeight: FontWeight.bold,
        fontSize: 36,
      ),
      headlineMedium: const TextStyle(
        fontFamily: 'Roboto',
        color: AppTheme.neonCyan,
        fontWeight: FontWeight.w600,
        fontSize: 24,
      ),
      bodyLarge: const TextStyle(
        fontFamily: 'Roboto',
        color: Color(0xFF94A3B8),
        fontSize: 18,
      ),
    ),
    cardTheme: CardThemeData(
      color: AppTheme.cardSurface,
      elevation: 6,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: Colors.white.withOpacity(0.08), width: 1),
      ),
    ),
  );
}

Future<void> _captureToFiles(
  WidgetTester tester,
  GlobalKey boundaryKey,
  double pixelRatio,
  List<String> outputPaths,
) async {
  await tester.runAsync(() async {
    final context = boundaryKey.currentContext;
    if (context != null) {
      await precacheImage(const AssetImage('assets/images/app_logo.png'), context);
    }
  });
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 250));

  await tester.runAsync(() async {
    final boundary = boundaryKey.currentContext!.findRenderObject()!
        as RenderRepaintBoundary;
    final image = await boundary.toImage(pixelRatio: pixelRatio);
    final byteData = await image.toByteData(format: ui.ImageByteFormat.png);
    final pngBytes = byteData!.buffer.asUint8List();
    for (final path in outputPaths) {
      final f = File(path);
      await f.parent.create(recursive: true);
      await f.writeAsBytes(pngBytes);
    }
  });
}

List<Map<String, dynamic>> _samplePlayers() => [
      {'nickname': 'TRIVIA KINGS', 'cumulative_score': 140, 'score': 140, 'is_connected': true},
      {'nickname': 'BAR CRAWLERS', 'cumulative_score': 120, 'score': 120, 'is_connected': true},
      {'nickname': 'BEER GENIUSES', 'cumulative_score': 100, 'score': 100, 'is_connected': true},
      {'nickname': 'HOP HEADS', 'cumulative_score': 90, 'score': 90, 'is_connected': true},
      {'nickname': 'PUB HEROES', 'cumulative_score': 80, 'score': 80, 'is_connected': true},
      {'nickname': 'QUIZ PRO QUO', 'cumulative_score': 70, 'score': 70, 'is_connected': true},
      {'nickname': 'LAST ORDERS', 'cumulative_score': 60, 'score': 60, 'is_connected': true},
    ];

List<Map<String, dynamic>> _sampleWinners() => [
      {'nickname': 'TRIVIA KINGS', 'score': 140},
      {'nickname': 'BAR CRAWLERS', 'score': 120},
      {'nickname': 'BEER GENIUSES', 'score': 100},
    ];

Future<void> _cleanupWidget(WidgetTester tester) async {
  await tester.pumpWidget(const SizedBox());
  await tester.pump(const Duration(seconds: 6));
  await tester.pump(const Duration(seconds: 6));
}

Future<void> _joinPlayerInTest(WidgetTester tester, String nickname) async {
  final nickField = find.byType(TextField).last;
  await tester.enterText(nickField, nickname);
  await tester.pump();
  final enterBtn = find.text('ENTER GAME');
  await tester.tap(enterBtn);
  await tester.pump(const Duration(milliseconds: 200));
  await tester.runAsync(() async {
    await Future.delayed(const Duration(milliseconds: 500));
  });
  await tester.pump(const Duration(milliseconds: 300));
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUpAll(() async {
    if (!_shouldCapture) return;
    await _loadAllFonts();
    SharedPreferences.setMockInitialValues({'tv_room_code': 'TRIV'});
    try {
      await SupabaseConfig.initialize();
    } catch (_) {}
  });

  setUp(() {
    SupabaseService.clearLocalPlayers();
  });

  group(
    'Capture Store Screenshots',
    () {
      testWidgets('TV Screenshot 1 - Live Question & Leaderboard Stage', (tester) async {
        tester.view.physicalSize = const Size(1920, 1080);
        tester.view.devicePixelRatio = 1.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const TvDisplayView(roomCode: 'TRIV', autoStart: false),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 400));

        RealtimeService.postLocalEvent({
          'event': 'leaderboard_updated',
          'room_code': 'TRIV',
          'players': _samplePlayers(),
        });
        await tester.pump(const Duration(milliseconds: 100));

        final nowMs = DateTime.now().millisecondsSinceEpoch;
        RealtimeService.postLocalEvent({
          'event': 'question_start',
          'room_code': 'TRIV',
          'round_number': 2,
          'cumulative_question_index': 14,
          'question_index_in_round': 4,
          'total_questions_in_round': 10,
          'category': 'Science & Technology',
          'difficulty': 'Standard',
          'question_id': 'store_tv_q1',
          'question_text':
              'What chemical element has the atomic symbol "Au" on the periodic table?',
          'options': {
            'A': 'Gold',
            'B': 'Silver',
            'C': 'Argon',
            'D': 'Platinum',
          },
          'correct_option': 'A',
          'duration_seconds': 20,
          'timer_ends_at_epoch_ms': nowMs + 16000,
          'game_play_mode': 'Auto',
        });
        await tester.pump(const Duration(milliseconds: 500));

        await _captureToFiles(tester, key, 1.5, [
          r'e:\Coding\BarRoomTrivia\amazon_store_assets\fire_tv_screenshot_1.png',
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\tv_screenshot_1.png',
        ]);

        await _cleanupWidget(tester);
      });

      testWidgets('TV Screenshot 2 - Round Completed & Top 3 Winners', (tester) async {
        tester.view.physicalSize = const Size(1920, 1080);
        tester.view.devicePixelRatio = 1.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const TvDisplayView(roomCode: 'TRIV', autoStart: false),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 400));

        RealtimeService.postLocalEvent({
          'event': 'leaderboard_updated',
          'room_code': 'TRIV',
          'players': _samplePlayers(),
        });
        await tester.pump(const Duration(milliseconds: 100));

        RealtimeService.postLocalEvent({
          'event': 'round_completed',
          'room_code': 'TRIV',
          'completed_round': 2,
          'next_round': 3,
          'delay_seconds': 120,
          'top_3_winners': _sampleWinners(),
        });
        await tester.pump(const Duration(milliseconds: 600));

        await _captureToFiles(tester, key, 1.5, [
          r'e:\Coding\BarRoomTrivia\amazon_store_assets\fire_tv_screenshot_2.png',
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\tv_screenshot_2.png',
        ]);

        await _cleanupWidget(tester);
      });

      testWidgets('TV Screenshot 3 - Waiting Lobby & Scan to Join', (tester) async {
        tester.view.physicalSize = const Size(1920, 1080);
        tester.view.devicePixelRatio = 1.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const TvDisplayView(roomCode: 'TRIV', autoStart: false),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 500));

        RealtimeService.postLocalEvent({
          'event': 'leaderboard_updated',
          'room_code': 'TRIV',
          'players': _samplePlayers(),
        });
        await tester.pump(const Duration(milliseconds: 300));

        await _captureToFiles(tester, key, 1.5, [
          r'e:\Coding\BarRoomTrivia\amazon_store_assets\fire_tv_screenshot_3.png',
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\tv_screenshot_3.png',
        ]);

        await _cleanupWidget(tester);
      });

      testWidgets('TV Screenshot 4 - Live Answer Reveal', (tester) async {
        tester.view.physicalSize = const Size(1920, 1080);
        tester.view.devicePixelRatio = 1.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const TvDisplayView(roomCode: 'TRIV', autoStart: false),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 400));

        RealtimeService.postLocalEvent({
          'event': 'leaderboard_updated',
          'room_code': 'TRIV',
          'players': _samplePlayers(),
        });
        await tester.pump(const Duration(milliseconds: 100));

        final nowMs = DateTime.now().millisecondsSinceEpoch;
        RealtimeService.postLocalEvent({
          'event': 'question_start',
          'room_code': 'TRIV',
          'round_number': 1,
          'cumulative_question_index': 6,
          'question_index_in_round': 6,
          'total_questions_in_round': 10,
          'category': 'Homebrewing Beer',
          'difficulty': 'Standard',
          'question_id': 'store_tv_q4',
          'question_text':
              'Which hop variety is famous for its bright grapefruit and tropical citrus aroma in IPAs?',
          'options': {
            'A': 'Citra',
            'B': 'Saaz',
            'C': 'Fuggles',
            'D': 'Hallertau',
          },
          'correct_option': 'A',
          'duration_seconds': 20,
          'timer_ends_at_epoch_ms': nowMs + 5000,
          'game_play_mode': 'Auto',
        });
        await tester.pump(const Duration(milliseconds: 300));
        await tester.runAsync(() => Future.delayed(const Duration(seconds: 4)));

        RealtimeService.postLocalEvent({
          'event': 'timer_expired',
          'room_code': 'TRIV',
          'question_id': 'store_tv_q4',
          'correct_option': 'A',
          'game_play_mode': 'Auto',
          'next_question_starts_at_epoch_ms': DateTime.now().millisecondsSinceEpoch + 12000,
        });
        await tester.pump(const Duration(milliseconds: 500));

        await _captureToFiles(tester, key, 1.5, [
          r'e:\Coding\BarRoomTrivia\amazon_store_assets\fire_tv_screenshot_4.png',
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\tv_screenshot_4.png',
        ]);

        await _cleanupWidget(tester);
      });

      testWidgets('TV Screenshot 5 - Pre-Game Countdown Screen', (tester) async {
        tester.view.physicalSize = const Size(1920, 1080);
        tester.view.devicePixelRatio = 1.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const TvDisplayView(roomCode: 'TRIV', autoStart: false),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 400));

        RealtimeService.postLocalEvent({
          'event': 'leaderboard_updated',
          'room_code': 'TRIV',
          'players': _samplePlayers(),
        });
        await tester.pump(const Duration(milliseconds: 100));

        final nowMs = DateTime.now().millisecondsSinceEpoch;
        RealtimeService.postLocalEvent({
          'event': 'pre_game_countdown',
          'room_code': 'TRIV',
          'starts_at_epoch_ms': nowMs + 15000,
          'duration_seconds': 15,
          'round_number': 1,
          'genre': 'Rock & Roll Classics',
        });
        await tester.pump(const Duration(milliseconds: 500));

        await _captureToFiles(tester, key, 1.5, [
          r'e:\Coding\BarRoomTrivia\amazon_store_assets\fire_tv_screenshot_5.png',
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\tv_screenshot_5.png',
        ]);

        await _cleanupWidget(tester);
      });

      testWidgets('TV Screenshot 6 - Fullscreen Bar Signage & How to Play', (tester) async {
        tester.view.physicalSize = const Size(1920, 1080);
        tester.view.devicePixelRatio = 1.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const TvDisplayView(roomCode: 'TRIV', autoStart: false),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 400));

        RealtimeService.postLocalEvent({
          'event': 'ad_mode_toggled',
          'room_code': 'TRIV',
          'is_ad_mode_active': true,
          'ad_slide_duration_seconds': 20,
        });
        await tester.pump(const Duration(milliseconds: 600));

        await _captureToFiles(tester, key, 1.5, [
          r'e:\Coding\BarRoomTrivia\amazon_store_assets\fire_tv_screenshot_6.png',
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\tv_screenshot_6.png',
        ]);

        await _cleanupWidget(tester);
      });

      testWidgets('Tablet Screenshot 1 - Live Player Question Screen', (tester) async {
        tester.view.physicalSize = const Size(1920, 1200);
        tester.view.devicePixelRatio = 1.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const PlayerControllerView(initialRoomCode: 'TRIV'),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 400));
        await _joinPlayerInTest(tester, 'TRIVIA KINGS');

        RealtimeService.postLocalEvent({
          'event': 'leaderboard_updated',
          'room_code': 'TRIV',
          'players': _samplePlayers(),
        });

        final nowMs = DateTime.now().millisecondsSinceEpoch;
        RealtimeService.postLocalEvent({
          'event': 'question_start',
          'room_code': 'TRIV',
          'round_number': 1,
          'cumulative_question_index': 3,
          'question_index_in_round': 3,
          'total_questions_in_round': 10,
          'category': 'Movies & Hollywood',
          'difficulty': 'Standard',
          'question_id': 'store_tab_q1',
          'question_text':
              'Who directed the 1993 Academy Award-winning blockbuster Jurassic Park?',
          'options': {
            'A': 'Steven Spielberg',
            'B': 'James Cameron',
            'C': 'George Lucas',
            'D': 'Ridley Scott',
          },
          'correct_option': 'A',
          'duration_seconds': 20,
          'timer_ends_at_epoch_ms': nowMs + 15000,
          'game_play_mode': 'Auto',
        });
        await tester.pump(const Duration(milliseconds: 500));

        await _captureToFiles(tester, key, 1.5, [
          r'e:\Coding\BarRoomTrivia\amazon_store_assets\tablet_screenshot_1.png',
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\tablet_screenshot_1.png',
        ]);

        await _cleanupWidget(tester);
      });

      testWidgets('Tablet Screenshot 2 - Host Control Dashboard', (tester) async {
        tester.view.physicalSize = const Size(1920, 1200);
        tester.view.devicePixelRatio = 1.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        SupabaseService.syncPlayersFromBroadcast('TRIV', _samplePlayers());

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const HostDashboardView(initialRoomCode: 'TRIV'),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 500));

        RealtimeService.postLocalEvent({
          'event': 'leaderboard_updated',
          'room_code': 'TRIV',
          'players': _samplePlayers(),
        });
        await tester.pump(const Duration(milliseconds: 400));

        await _captureToFiles(tester, key, 1.5, [
          r'e:\Coding\BarRoomTrivia\amazon_store_assets\tablet_screenshot_2.png',
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\tablet_screenshot_2.png',
        ]);

        await _cleanupWidget(tester);
      });

      testWidgets('Tablet Screenshot 3 - Player Round Results & Intermission', (tester) async {
        tester.view.physicalSize = const Size(1920, 1200);
        tester.view.devicePixelRatio = 1.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const PlayerControllerView(initialRoomCode: 'TRIV'),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 400));
        await _joinPlayerInTest(tester, 'TRIVIA KINGS');

        RealtimeService.postLocalEvent({
          'event': 'leaderboard_updated',
          'room_code': 'TRIV',
          'players': _samplePlayers(),
        });
        RealtimeService.postLocalEvent({
          'event': 'round_completed',
          'room_code': 'TRIV',
          'completed_round': 2,
          'next_round': 3,
          'delay_seconds': 120,
          'top_3_winners': _sampleWinners(),
        });
        await tester.pump(const Duration(milliseconds: 600));

        await _captureToFiles(tester, key, 1.5, [
          r'e:\Coding\BarRoomTrivia\amazon_store_assets\tablet_screenshot_3.png',
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\tablet_screenshot_3.png',
        ]);

        await _cleanupWidget(tester);
      });

      testWidgets('Phone Screenshot 1 - Mobile Player Question Screen', (tester) async {
        tester.view.physicalSize = const Size(1080, 1920);
        tester.view.devicePixelRatio = 2.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const PlayerControllerView(initialRoomCode: 'TRIV'),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 400));
        await _joinPlayerInTest(tester, 'TRIVIA KINGS');

        RealtimeService.postLocalEvent({
          'event': 'leaderboard_updated',
          'room_code': 'TRIV',
          'players': _samplePlayers(),
        });

        final nowMs = DateTime.now().millisecondsSinceEpoch;
        RealtimeService.postLocalEvent({
          'event': 'question_start',
          'room_code': 'TRIV',
          'round_number': 1,
          'cumulative_question_index': 3,
          'question_index_in_round': 3,
          'total_questions_in_round': 10,
          'category': 'Movies & Hollywood',
          'difficulty': 'Standard',
          'question_id': 'store_phone_q1',
          'question_text':
              'Who directed the 1993 Academy Award-winning blockbuster Jurassic Park?',
          'options': {
            'A': 'Steven Spielberg',
            'B': 'James Cameron',
            'C': 'George Lucas',
            'D': 'Ridley Scott',
          },
          'correct_option': 'A',
          'duration_seconds': 20,
          'timer_ends_at_epoch_ms': nowMs + 15000,
          'game_play_mode': 'Auto',
        });
        await tester.pump(const Duration(milliseconds: 500));

        await _captureToFiles(tester, key, 2.5, [
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\phone_screenshot_1.png',
        ]);

        await _cleanupWidget(tester);
      });

      testWidgets('Phone Screenshot 2 - Mobile Answer Feedback & Score', (tester) async {
        tester.view.physicalSize = const Size(1080, 1920);
        tester.view.devicePixelRatio = 2.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const PlayerControllerView(initialRoomCode: 'TRIV'),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 400));
        await _joinPlayerInTest(tester, 'TRIVIA KINGS');

        RealtimeService.postLocalEvent({
          'event': 'leaderboard_updated',
          'room_code': 'TRIV',
          'players': _samplePlayers(),
        });

        final nowMs = DateTime.now().millisecondsSinceEpoch;
        RealtimeService.postLocalEvent({
          'event': 'question_start',
          'room_code': 'TRIV',
          'round_number': 1,
          'cumulative_question_index': 3,
          'question_index_in_round': 3,
          'total_questions_in_round': 10,
          'category': 'Movies & Hollywood',
          'difficulty': 'Standard',
          'question_id': 'store_phone_q2',
          'question_text':
              'Who directed the 1993 Academy Award-winning blockbuster Jurassic Park?',
          'options': {
            'A': 'Steven Spielberg',
            'B': 'James Cameron',
            'C': 'George Lucas',
            'D': 'Ridley Scott',
          },
          'correct_option': 'A',
          'duration_seconds': 20,
          'timer_ends_at_epoch_ms': nowMs + 15000,
          'game_play_mode': 'Auto',
        });
        await tester.pump(const Duration(milliseconds: 400));

        await tester.tap(find.text('Steven Spielberg'));
        await tester.pump(const Duration(milliseconds: 200));

        RealtimeService.postLocalEvent({
          'event': 'timer_expired',
          'room_code': 'TRIV',
          'question_id': 'store_phone_q2',
          'correct_option': 'A',
          'game_play_mode': 'Auto',
        });
        await tester.pump(const Duration(milliseconds: 600));

        await _captureToFiles(tester, key, 2.5, [
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\phone_screenshot_2.png',
        ]);

        await _cleanupWidget(tester);
      });

      testWidgets('Phone Screenshot 3 - Mobile Host Dashboard', (tester) async {
        tester.view.physicalSize = const Size(1080, 1920);
        tester.view.devicePixelRatio = 2.5;
        addTearDown(() {
          tester.view.resetPhysicalSize();
          tester.view.resetDevicePixelRatio();
        });

        SupabaseService.syncPlayersFromBroadcast('TRIV', _samplePlayers());

        final key = GlobalKey();
        await tester.pumpWidget(
          RepaintBoundary(
            key: key,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: _buildScreenshotTheme(),
              home: const HostDashboardView(initialRoomCode: 'TRIV'),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 500));

        RealtimeService.postLocalEvent({
          'event': 'leaderboard_updated',
          'room_code': 'TRIV',
          'players': _samplePlayers(),
        });
        await tester.pump(const Duration(milliseconds: 400));

        await _captureToFiles(tester, key, 2.5, [
          r'e:\Coding\BarRoomTrivia\assets\google_play_store\phone_screenshot_3.png',
        ]);

        await _cleanupWidget(tester);
      });
    },
    skip: !_shouldCapture,
  );
}
