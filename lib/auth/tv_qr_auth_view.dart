import 'dart:async';
import 'dart:math';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';
import 'package:qr_flutter/qr_flutter.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import '../shared/config/supabase_config.dart';
import '../shared/services/broadcast_sync.dart';
import '../shared/services/mqtt_service.dart';
import '../shared/services/realtime_service.dart';
import '../shared/theme/app_theme.dart';
import '../utils/app_exit.dart';

/// Pure Android TV & Big-Screen QR Code Authentication Screen
/// Displays a high-contrast QR code and listens for mobile host sign-in.
/// Once the host signs in on mobile, the TV automatically advances to the
/// "Waiting for Host to Start a Game" stage.
class TvQrAuthView extends StatefulWidget {
  const TvQrAuthView({super.key});

  @override
  State<TvQrAuthView> createState() => _TvQrAuthViewState();
}

class _TvQrAuthViewState extends State<TvQrAuthView> with SingleTickerProviderStateMixin {
  late String _deviceToken;
  late String _userCode;
  late String _qrAuthUrl;

  RealtimeChannel? _authChannel;
  Timer? _countdownTimer;
  int _remainingSeconds = 300; // 5-minute TTL
  bool _isAuthorized = false;
  String _authorizedUserName = '';
  bool _isRefreshing = false;

  final FocusNode _refreshFocusNode = FocusNode(debugLabel: 'RefreshFocusNode');

  late AnimationController _animController;
  late Animation<double> _pulseAnimation;

  RealtimeChannel? _roomChannel;
  RealtimeChannel? _userCodeChannel;
  RealtimeChannel? _globalChannel;
  Timer? _pollingTimer;
  StreamSubscription<Map<String, dynamic>>? _mqttPairingSubscription;
  StreamSubscription<Map<String, dynamic>>? _localBusSubscription;
  StreamSubscription<AuthState>? _authStateSubscription;
  bool _channelsCleanedUp = false;

  void _cleanupPairingChannels() {
    if (_channelsCleanedUp) return;
    _channelsCleanedUp = true;

    if (_deviceToken.isNotEmpty) {
      MqttService().unsubscribeTopic('device_auth_$_deviceToken');
    }
    if (_userCode.isNotEmpty) {
      MqttService().unsubscribeFromRoom(_userCode);
    }
    if (_authChannel != null) {
      try {
        _authChannel!.unsubscribe();
        SupabaseConfig.client.removeChannel(_authChannel!);
      } catch (_) {}
      _authChannel = null;
    }
    if (_roomChannel != null) {
      try {
        _roomChannel!.unsubscribe();
        SupabaseConfig.client.removeChannel(_roomChannel!);
      } catch (_) {}
      _roomChannel = null;
    }
    if (_userCodeChannel != null) {
      try {
        _userCodeChannel!.unsubscribe();
        SupabaseConfig.client.removeChannel(_userCodeChannel!);
      } catch (_) {}
      _userCodeChannel = null;
    }
    if (_globalChannel != null) {
      try {
        _globalChannel!.unsubscribe();
        SupabaseConfig.client.removeChannel(_globalChannel!);
      } catch (_) {}
      _globalChannel = null;
    }
  }

  @override
  void initState() {
    super.initState();
    _animController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1400),
    )..repeat(reverse: true);

    _pulseAnimation = Tween<double>(begin: 0.96, end: 1.04).animate(
      CurvedAnimation(parent: _animController, curve: Curves.easeInOut),
    );

    // If already signed in on this device, automatically acknowledge and proceed!
    final currentAuthUser = Supabase.instance.client.auth.currentUser;
    if (currentAuthUser != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && !_isAuthorized) {
          _handleDeviceAuthorized({
            'user_id': currentAuthUser.id,
            'user_info': {
              'email': currentAuthUser.email,
              'display_name': currentAuthUser.userMetadata?['display_name'] ??
                  currentAuthUser.email?.split('@').first ??
                  'Host',
            },
          });
        }
      });
    }

    _authStateSubscription = Supabase.instance.client.auth.onAuthStateChange.listen((data) {
      if (_isAuthorized || !mounted) return;
      if (data.event == AuthChangeEvent.signedIn && data.session?.user != null) {
        final u = data.session!.user;
        _handleDeviceAuthorized({
          'user_id': u.id,
          'user_info': {
            'email': u.email,
            'display_name': u.userMetadata?['display_name'] ?? u.email?.split('@').first ?? 'Host',
          },
        });
      }
    });

    _generateNewPairingSession();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _refreshFocusNode.requestFocus();
    });
  }

  @override
  void dispose() {
    _cleanupPairingChannels();
    _pollingTimer?.cancel();
    _countdownTimer?.cancel();
    _mqttPairingSubscription?.cancel();
    _localBusSubscription?.cancel();
    _authStateSubscription?.cancel();
    _animController.dispose();
    _refreshFocusNode.dispose();
    super.dispose();
  }

  void _generateNewPairingSession() {
    final random = Random();
    final randomDigits = 1000 + random.nextInt(9000);
    _userCode = 'TRIV-$randomDigits';
    final timestamp = DateTime.now().millisecondsSinceEpoch;
    final randomHex = random.nextInt(0xFFFFFF).toRadixString(16).padLeft(6, '0');
    _deviceToken = 'tv_${timestamp}_$randomHex';

    // Universal pairing URL (direct /tv-auth route + query fallback)
    final origin = kIsWeb ? Uri.base.origin : 'https://barroomstrivia.com';
    _qrAuthUrl = '$origin/tv-auth?device_token=$_deviceToken&user_code=$_userCode&room=$_userCode&view=auth';

    _remainingSeconds = 300;
    _subscribeToPairingChannel();
    _startCountdown();
  }

  bool _matchesThisTvPairing(Map<String, dynamic> data) {
    final token = data['device_token']?.toString().trim();
    final rawCode = (data['user_code'] ?? data['room_code'])?.toString().trim().toUpperCase();
    final normUserCode = _userCode.toUpperCase();
    final strippedUserCode = normUserCode.replaceAll('-', '');

    if (token != null && token.isNotEmpty && token == _deviceToken) {
      return true;
    }
    if (rawCode != null && rawCode.isNotEmpty) {
      if (rawCode == normUserCode || rawCode.replaceAll('-', '') == strippedUserCode) {
        return true;
      }
    }
    return false;
  }

  void _subscribeToPairingChannel() {
    _channelsCleanedUp = false;
    if (_authChannel != null) {
      try { SupabaseConfig.client.removeChannel(_authChannel!); } catch (_) {}
      _authChannel = null;
    }
    if (_roomChannel != null) {
      try { SupabaseConfig.client.removeChannel(_roomChannel!); } catch (_) {}
      _roomChannel = null;
    }
    if (_userCodeChannel != null) {
      try { SupabaseConfig.client.removeChannel(_userCodeChannel!); } catch (_) {}
      _userCodeChannel = null;
    }
    if (_globalChannel != null) {
      try { SupabaseConfig.client.removeChannel(_globalChannel!); } catch (_) {}
      _globalChannel = null;
    }
    _pollingTimer?.cancel();
    _mqttPairingSubscription?.cancel();
    _localBusSubscription?.cancel();

    void handleIncomingPairing(Map<String, dynamic> data) {
      if (_isAuthorized || !mounted) return;
      final ev = (data['event'] ?? data['type'])?.toString().toLowerCase();
      if (ev == 'device_authorized' ||
          ev == 'pre_game_countdown' ||
          ev == 'question_start' ||
          ev == 'start_game') {
        if (_matchesThisTvPairing(data)) {
          _countdownTimer?.cancel();
          _handleDeviceAuthorized(data);
        }
      }
    }

    // 1. Cross-tab & local bus event listener (instant local web synchronization)
    BroadcastSync.listen(handleIncomingPairing);
    _localBusSubscription = RealtimeService.localEventStream.listen(handleIncomingPairing);

    // 2. MQTT real-time subscription strictly for this TV's token & room code
    final mqtt = MqttService();
    mqtt.connect();
    mqtt.subscribeTopic('device_auth_$_deviceToken');
    mqtt.subscribeTopic('barrooms_trivia/room_$_userCode');
    final stripped = _userCode.replaceAll('-', '');
    if (stripped != _userCode) {
      mqtt.subscribeTopic('barrooms_trivia/room_$stripped');
    }

    _mqttPairingSubscription = mqtt.eventStream.listen(handleIncomingPairing);

    try {
      final channelName = 'device_auth_$_deviceToken';
      _authChannel = SupabaseConfig.client.channel(channelName);

      _authChannel!
          .onBroadcast(
            event: 'device_authorized',
            callback: (payload) {
              if (_matchesThisTvPairing(payload) || payload['device_token'] == null) {
                _handleDeviceAuthorized(payload);
              }
            },
          )
          .subscribe();

      _userCodeChannel = SupabaseConfig.client.channel('room_$_userCode');
      _userCodeChannel!
          .onBroadcast(
            event: 'device_authorized',
            callback: (payload) {
              if (_matchesThisTvPairing(payload)) {
                _handleDeviceAuthorized(payload);
              }
            },
          )
          .onBroadcast(
            event: 'question_start',
            callback: (payload) {
              if (_matchesThisTvPairing({...payload, 'room_code': payload['room_code'] ?? _userCode})) {
                _handleDeviceAuthorized({...payload, 'event': 'question_start', 'user_info': {'display_name': 'Host'}});
              }
            },
          )
          .onBroadcast(
            event: 'pre_game_countdown',
            callback: (payload) {
              if (_matchesThisTvPairing({...payload, 'room_code': payload['room_code'] ?? _userCode})) {
                _handleDeviceAuthorized({...payload, 'event': 'pre_game_countdown', 'user_info': {'display_name': 'Host'}});
              }
            },
          )
          .subscribe();

      // Database-level Polling fallback: check if host signed in & created game session
      _pollingTimer = Timer.periodic(const Duration(seconds: 2), (_) async {
        if (_isAuthorized || !mounted) return;
        try {
          final list = await SupabaseConfig.client
              .from('game_sessions')
              .select()
              .eq('room_code', _userCode)
              .limit(1)
              .timeout(const Duration(seconds: 1));
          if (list.isNotEmpty && mounted) {
            final session = list.first;
            _handleDeviceAuthorized({
              'user_id': session['host_id'],
              'user_info': {'display_name': 'Host'},
            });
          }
        } catch (_) {}
      });
    } catch (e) {
      debugPrint('Error subscribing to TV auth channel: $e');
    }
  }

  void _handleDeviceAuthorized(Map<String, dynamic> payload) async {
    if (_isAuthorized) return;

    _pollingTimer?.cancel();
    _countdownTimer?.cancel();
    _mqttPairingSubscription?.cancel();

    final ev = (payload['event'] ?? payload['type'])?.toString().toLowerCase();
    final isGameImmediate = (ev == 'pre_game_countdown' || ev == 'question_start' || ev == 'start_game');

    setState(() {
      _isAuthorized = true;
      final userInfo = payload['user_info'] as Map<String, dynamic>?;
      _authorizedUserName = userInfo?['display_name'] ?? userInfo?['email'] ?? 'Host';
    });

    // Host is authorized to control TV display (host is not registered as a player)

    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool('onboardingCompleted', true);
    await prefs.setString('tv_authorized_user', _authorizedUserName);
    await prefs.setString('tv_authorized_id', payload['user_id']?.toString() ?? '');
    await prefs.setString('tv_room_code', _userCode);

    // If game has already started, transition to TV stage instantly!
    final delayMs = isGameImmediate ? 150 : 1200;
    await Future.delayed(Duration(milliseconds: delayMs));
    if (mounted) {
      _cleanupPairingChannels();
      final autoParam = isGameImmediate ? '&auto_start=true' : '';
      context.go('/tv?room=$_userCode$autoParam');
    }
  }

  void _startCountdown() {
    _countdownTimer?.cancel();
    _countdownTimer = Timer.periodic(const Duration(seconds: 1), (timer) {
      if (!mounted) return;
      if (_remainingSeconds > 0) {
        setState(() => _remainingSeconds--);
      } else {
        timer.cancel();
        _handleRefresh();
      }
    });
  }

  void _handleRefresh() {
    setState(() => _isRefreshing = true);
    _generateNewPairingSession();
    Future.delayed(const Duration(milliseconds: 400), () {
      if (mounted) setState(() => _isRefreshing = false);
    });
  }

  String _formatTimer(int seconds) {
    final m = seconds ~/ 60;
    final s = seconds % 60;
    return '${m.toString().padLeft(2, '0')}:${s.toString().padLeft(2, '0')}';
  }

  bool _isExitDialogOpen = false;

  void _showExitApplicationDialog() {
    if (_isExitDialogOpen) return;
    setState(() => _isExitDialogOpen = true);

    bool isCancelFocused = false;
    bool isYesFocused = true;

    void handleConfirmExit(BuildContext dialogContext) {
      if (mounted) setState(() => _isExitDialogOpen = false);
      Navigator.of(dialogContext).pop();
      exitApplication();
    }

    void handleCancelExit(BuildContext dialogContext) {
      if (mounted) setState(() => _isExitDialogOpen = false);
      Navigator.of(dialogContext).pop();
    }

    showDialog(
      context: context,
      barrierDismissible: false,
      builder: (dialogContext) => PopScope(
        canPop: false,
        onPopInvokedWithResult: (didPop, result) {},
        child: CallbackShortcuts(
          bindings: {
            const SingleActivator(LogicalKeyboardKey.select): () =>
                isCancelFocused ? handleCancelExit(dialogContext) : handleConfirmExit(dialogContext),
            const SingleActivator(LogicalKeyboardKey.enter): () =>
                isCancelFocused ? handleCancelExit(dialogContext) : handleConfirmExit(dialogContext),
            const SingleActivator(LogicalKeyboardKey.numpadEnter): () =>
                isCancelFocused ? handleCancelExit(dialogContext) : handleConfirmExit(dialogContext),
            const SingleActivator(LogicalKeyboardKey.gameButtonA): () =>
                isCancelFocused ? handleCancelExit(dialogContext) : handleConfirmExit(dialogContext),
          },
          child: AlertDialog(
            backgroundColor: AppTheme.cardSurface,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(20),
              side: BorderSide(color: AppTheme.neonCyan.withValues(alpha: 0.3), width: 1.5),
            ),
            title: const Text(
              'Exit Application',
              style: TextStyle(color: Colors.white, fontWeight: FontWeight.bold, fontSize: 20),
            ),
            actionsAlignment: MainAxisAlignment.end,
            actions: [
              StatefulBuilder(
                builder: (ctx, setBtnState) {
                  return Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      OutlinedButton(
                        autofocus: true,
                        onFocusChange: (hasF) => setBtnState(() {
                          isYesFocused = hasF;
                          if (hasF) isCancelFocused = false;
                        }),
                        style: OutlinedButton.styleFrom(
                          backgroundColor: isYesFocused ? AppTheme.neonCyan : Colors.transparent,
                          foregroundColor: isYesFocused ? Colors.black : Colors.white70,
                          side: BorderSide(
                            color: isYesFocused ? AppTheme.neonCyan : Colors.white24,
                            width: isYesFocused ? 2.0 : 1.0,
                          ),
                          padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 12),
                          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                          elevation: isYesFocused ? 6 : 0,
                        ),
                        onPressed: () => handleConfirmExit(dialogContext),
                        child: Text(
                          'Yes',
                          style: TextStyle(
                            color: isYesFocused ? Colors.black : Colors.white70,
                            fontWeight: FontWeight.bold,
                            fontSize: 16,
                          ),
                        ),
                      ),
                      const SizedBox(width: 12),
                      OutlinedButton(
                        onFocusChange: (hasF) => setBtnState(() {
                          isCancelFocused = hasF;
                          if (hasF) isYesFocused = false;
                        }),
                        style: OutlinedButton.styleFrom(
                          backgroundColor: isCancelFocused ? AppTheme.neonCyan : Colors.transparent,
                          foregroundColor: isCancelFocused ? Colors.black : Colors.white70,
                          side: BorderSide(
                            color: isCancelFocused ? AppTheme.neonCyan : Colors.white24,
                            width: isCancelFocused ? 2.0 : 1.0,
                          ),
                          padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 12),
                          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                          elevation: isCancelFocused ? 6 : 0,
                        ),
                        onPressed: () => handleCancelExit(dialogContext),
                        child: Text(
                          'Cancel',
                          style: TextStyle(
                            color: isCancelFocused ? Colors.black : Colors.white70,
                            fontWeight: FontWeight.bold,
                            fontSize: 16,
                          ),
                        ),
                      ),
                    ],
                  );
                },
              ),
            ],
          ),
        ),
      ),
    ).then((_) {
      if (mounted) setState(() => _isExitDialogOpen = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    final size = MediaQuery.of(context).size;
    final isLandscape = size.width > size.height;

    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, result) {
        if (didPop) return;
        _showExitApplicationDialog();
      },
      child: CallbackShortcuts(
        bindings: {
          const SingleActivator(LogicalKeyboardKey.escape): _showExitApplicationDialog,
          const SingleActivator(LogicalKeyboardKey.goBack): _showExitApplicationDialog,
        },
        child: Scaffold(
          backgroundColor: AppTheme.darkBackground,
          body: SafeArea(
            child: _isAuthorized
                ? _buildAuthorizedCelebration()
                : (isLandscape ? _buildLandscapeTvLayout() : _buildPortraitLayout()),
          ),
        ),
      ),
    );
  }

  Widget _buildAuthorizedCelebration() {
    return Center(
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Container(
            padding: const EdgeInsets.all(28),
            decoration: BoxDecoration(
              color: AppTheme.neonGreen.withValues(alpha: 0.15),
              shape: BoxShape.circle,
              border: Border.all(color: AppTheme.neonGreen, width: 3),
              boxShadow: [
                BoxShadow(
                  color: AppTheme.neonGreen.withValues(alpha: 0.4),
                  blurRadius: 32,
                  spreadRadius: 6,
                ),
              ],
            ),
            child: const Icon(Icons.check_circle, size: 96, color: AppTheme.neonGreen),
          ),
          const SizedBox(height: 32),
          const Text(
            'HOST SIGNED IN!',
            style: TextStyle(
              fontSize: 36,
              fontWeight: FontWeight.w900,
              letterSpacing: 3.0,
              color: Colors.white,
            ),
          ),
          const SizedBox(height: 12),
          Text(
            'Welcome, $_authorizedUserName! Waiting for host to start a game...',
            textAlign: TextAlign.center,
            style: const TextStyle(
              fontSize: 20,
              fontWeight: FontWeight.bold,
              color: AppTheme.neonCyan,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildLandscapeTvLayout() {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 56.0, vertical: 28.0),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: [
          // Left Column: Branding & Mobile Sign-In Steps
          Expanded(
            flex: 6,
            child: SingleChildScrollView(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  Row(
                    children: [
                      ClipRRect(
                        borderRadius: BorderRadius.circular(16),
                        child: Image.asset(
                          'assets/images/app_logo.png',
                          width: 60,
                          height: 60,
                          fit: BoxFit.cover,
                          errorBuilder: (context, error, stackTrace) => Container(
                            padding: const EdgeInsets.all(12),
                            decoration: BoxDecoration(
                              color: AppTheme.neonCyan.withValues(alpha: 0.15),
                              borderRadius: BorderRadius.circular(16),
                              border: Border.all(color: AppTheme.neonCyan, width: 2),
                            ),
                            child: const Icon(Icons.tv, color: AppTheme.neonCyan, size: 36),
                          ),
                        ),
                      ),
                      const SizedBox(width: 16),
                      const Text(
                        'BAR ROOMS TRIVIA',
                        style: TextStyle(
                          fontSize: 32,
                          fontWeight: FontWeight.w900,
                          letterSpacing: 2.5,
                          color: Colors.white,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 28),
                  const Text(
                    'Host Sign-In Required',
                    style: TextStyle(
                      fontSize: 36,
                      fontWeight: FontWeight.w900,
                      color: Colors.white,
                    ),
                  ),
                  const SizedBox(height: 14),
                  const Text(
                    '1. Open your phone camera or QR scanner\n'
                    '2. Point your camera at the QR code on the right\n'
                    '3. Sign in or Sign up on your phone\n'
                    '4. This TV will automatically connect and wait for you to start the game!',
                    style: TextStyle(
                      fontSize: 18,
                      height: 1.7,
                      color: Colors.white70,
                    ),
                  ),
                  const SizedBox(height: 28),
                  // D-Pad Remote Action: Refresh QR Code
                  Focus(
                    focusNode: _refreshFocusNode,
                    autofocus: true,
                    onKeyEvent: (node, event) {
                      if (event is KeyDownEvent) {
                        final key = event.logicalKey;
                        if (key == LogicalKeyboardKey.select ||
                            key == LogicalKeyboardKey.enter ||
                            key == LogicalKeyboardKey.space ||
                            key == LogicalKeyboardKey.gameButtonA ||
                            key == LogicalKeyboardKey.numpadEnter) {
                          _handleRefresh();
                          return KeyEventResult.handled;
                        }
                      }
                      return KeyEventResult.ignored;
                    },
                    child: Builder(
                      builder: (context) {
                        final isFocused = Focus.of(context).hasFocus;
                        return OutlinedButton.icon(
                          style: OutlinedButton.styleFrom(
                            foregroundColor: isFocused ? Colors.black : Colors.white70,
                            backgroundColor: isFocused ? AppTheme.neonCyan : Colors.transparent,
                            side: BorderSide(
                              color: isFocused ? Colors.white : Colors.white24,
                              width: isFocused ? 2.0 : 1.0,
                            ),
                            padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 12),
                            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                          ),
                          onPressed: _handleRefresh,
                          icon: _isRefreshing
                              ? const SizedBox(
                                  width: 18,
                                  height: 18,
                                  child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                                )
                              : Icon(Icons.refresh, size: 18, color: isFocused ? Colors.black : Colors.white70),
                          label: Text(
                            'REFRESH QR CODE',
                            style: TextStyle(
                              fontSize: 14,
                              fontWeight: FontWeight.bold,
                              letterSpacing: 1.0,
                              color: isFocused ? Colors.black : Colors.white70,
                            ),
                          ),
                        );
                      },
                    ),
                  ),
                  const SizedBox(height: 12),
                  Wrap(
                    spacing: 12,
                    runSpacing: 8,
                    children: [
                      TextButton.icon(
                        onPressed: () => context.go('/auth'),
                        icon: const Icon(Icons.login_rounded, size: 18, color: AppTheme.neonCyan),
                        label: const Text(
                          'SIGN IN DIRECTLY ON THIS DEVICE',
                          style: TextStyle(color: AppTheme.neonCyan, fontWeight: FontWeight.bold, fontSize: 13),
                        ),
                      ),
                      TextButton.icon(
                        onPressed: () => context.go('/hub'),
                        icon: const Icon(Icons.apps_rounded, size: 18, color: Colors.white70),
                        label: const Text(
                          'OPEN MODE HUB',
                          style: TextStyle(color: Colors.white70, fontWeight: FontWeight.bold, fontSize: 13),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 16),
                  Wrap(
                    crossAxisAlignment: WrapCrossAlignment.center,
                    spacing: 6,
                    runSpacing: 4,
                    children: [
                      const Icon(Icons.fiber_manual_record, size: 14, color: AppTheme.neonGreen),
                      const Text(
                        'Waiting for host phone sign-in  •  Expires in:',
                        style: TextStyle(fontSize: 14, color: Colors.white54),
                      ),
                      Text(
                        _formatTimer(_remainingSeconds),
                        style: const TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.bold,
                          color: AppTheme.neonYellow,
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(width: 48),
          // Right Column: Big High-Contrast QR Code & Manual Pairing Code
          Expanded(
            flex: 4,
            child: Center(
              child: ScaleTransition(
                scale: _pulseAnimation,
                child: Container(
                  padding: const EdgeInsets.all(28),
                  decoration: BoxDecoration(
                    color: AppTheme.cardSurface,
                    borderRadius: BorderRadius.circular(26),
                    border: Border.all(color: AppTheme.neonCyan.withValues(alpha: 0.5), width: 2.5),
                    boxShadow: [
                      BoxShadow(
                        color: AppTheme.neonCyan.withValues(alpha: 0.25),
                        blurRadius: 32,
                        spreadRadius: 4,
                      ),
                    ],
                  ),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Text(
                        'SCAN WITH PHONE',
                        style: TextStyle(
                          fontSize: 20,
                          fontWeight: FontWeight.w900,
                          letterSpacing: 2.0,
                          color: AppTheme.neonCyan,
                        ),
                      ),
                      const SizedBox(height: 18),
                      Container(
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: Colors.white,
                          borderRadius: BorderRadius.circular(18),
                        ),
                        child: QrImageView(
                          data: _qrAuthUrl,
                          version: QrVersions.auto,
                          size: 220,
                          backgroundColor: Colors.white,
                          eyeStyle: const QrEyeStyle(eyeShape: QrEyeShape.square, color: Colors.black),
                          dataModuleStyle: const QrDataModuleStyle(dataModuleShape: QrDataModuleShape.square, color: Colors.black),
                        ),
                      ),
                      const SizedBox(height: 18),
                      const Text(
                        'DISPLAY PAIRING CODE:',
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.bold,
                          letterSpacing: 1.5,
                          color: Colors.white54,
                        ),
                      ),
                      const SizedBox(height: 4),
                      SelectableText(
                        _userCode,
                        style: const TextStyle(
                          fontSize: 30,
                          fontWeight: FontWeight.w900,
                          letterSpacing: 3.5,
                          color: AppTheme.neonYellow,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildPortraitLayout() {
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(28.0),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Text(
              'BAR ROOMS TRIVIA',
              style: TextStyle(fontSize: 26, fontWeight: FontWeight.w900, letterSpacing: 2.0, color: Colors.white),
            ),
            const SizedBox(height: 8),
            const Text(
              'Scan to Sign In as Host',
              style: TextStyle(fontSize: 18, fontWeight: FontWeight.bold, color: AppTheme.neonCyan),
            ),
            const SizedBox(height: 24),
            Container(
              padding: const EdgeInsets.all(16),
              decoration: BoxDecoration(
                color: Colors.white,
                borderRadius: BorderRadius.circular(18),
              ),
              child: QrImageView(
                data: _qrAuthUrl,
                version: QrVersions.auto,
                size: 220,
              ),
            ),
            const SizedBox(height: 16),
            Text(
              _userCode,
              style: const TextStyle(fontSize: 28, fontWeight: FontWeight.w900, color: AppTheme.neonYellow, letterSpacing: 3),
            ),
            OutlinedButton.icon(
              style: OutlinedButton.styleFrom(
                foregroundColor: AppTheme.neonCyan,
                side: const BorderSide(color: AppTheme.neonCyan),
                padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 12),
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
              ),
              onPressed: _handleRefresh,
              icon: _isRefreshing
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2, color: AppTheme.neonCyan),
                    )
                  : const Icon(Icons.refresh, size: 18),
              label: const Text('REFRESH QR CODE'),
            ),
          ],
        ),
      ),
    );
  }
}
