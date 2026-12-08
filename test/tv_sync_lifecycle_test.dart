import 'package:flutter_test/flutter_test.dart';
import 'package:bar_rooms_trivia/shared/services/mqtt_service.dart';

void main() {
  group('MqttService topic reference counting', () {
    setUp(() {
      MqttService().dispose();
    });

    tearDown(() {
      MqttService().dispose();
    });

    test('keeps room topic subscribed when overlapping view disposes', () {
      final mqtt = MqttService();
      const roomCode = 'TRIV-1234';
      const topic = 'barrooms_trivia/room_TRIV-1234';
      const strippedTopic = 'barrooms_trivia/room_TRIV1234';

      // Pairing screen subscribes
      mqtt.subscribeToRoom(roomCode);
      expect(mqtt.isTopicSubscribed(topic), isTrue);
      expect(mqtt.topicRefCount(topic), 1);
      expect(mqtt.topicRefCount(strippedTopic), 1);

      // TV display screen mounts and subscribes before pairing screen disposes
      mqtt.subscribeToRoom(roomCode);
      expect(mqtt.topicRefCount(topic), 2);
      expect(mqtt.topicRefCount(strippedTopic), 2);

      // Pairing screen disposes and unsubscribes once
      mqtt.unsubscribeFromRoom(roomCode);
      expect(mqtt.isTopicSubscribed(topic), isTrue);
      expect(mqtt.isTopicSubscribed(strippedTopic), isTrue);
      expect(mqtt.topicRefCount(topic), 1);
      expect(mqtt.topicRefCount(strippedTopic), 1);

      // TV display screen disposes and unsubscribes the second time
      mqtt.unsubscribeFromRoom(roomCode);
      expect(mqtt.isTopicSubscribed(topic), isFalse);
      expect(mqtt.isTopicSubscribed(strippedTopic), isFalse);
      expect(mqtt.topicRefCount(topic), 0);
      expect(mqtt.topicRefCount(strippedTopic), 0);
    });
  });
}
