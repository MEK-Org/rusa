import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart'; // ignore: deprecated_member_use
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:rusa_dashboard/api.dart';
import 'package:rusa_dashboard/models.dart';
import 'package:rusa_dashboard/store.dart';
import 'package:rusa_dashboard/widgets/inbox_tab.dart';
import 'package:rusa_dashboard/widgets/obligation_card.dart';
import 'package:rusa_dashboard/widgets/work_tab.dart';
import 'package:rusa_dashboard/widgets/overview_tab.dart';
import 'package:rusa_dashboard/widgets/obligation_dialogs.dart';

import 'fakes.dart';

void main() {
  testWidgets(
    'creating from My Queue attributes the obligation to the durable principal',
    (tester) async {
      await tester.runAsync(() async {
        final api = FakeApi()
          ..threadsResult = [makeThread('root')]
          ..dashboardConfigResult = const DashboardConfigDto(
            quotaProviders: {},
            userPrincipalId: 'viewer-user',
            users: [
              UserPrincipalDto(id: 'viewer-user', email: 'viewer@example.test'),
            ],
          );
        final store = DashboardStore(api: api, stream: FakeStream());
        await store.init();
        addTearDown(store.dispose);

        await tester.binding.setSurfaceSize(const Size(1200, 900));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(body: OverviewTab(store: store)),
          ),
        );
        await tester.pump();
        await tester.pump();

        await tester.tap(find.text('New Obligation'));
        await tester.pumpAndSettle();

        // Show the viewer's label while retaining their principal for submission.
        expect(find.text('Operator'), findsOneWidget);
        await tester.enterText(
          find.widgetWithText(TextFormField, 'e.g. Game Type'),
          'Decide the cutover date',
        );
        await tester.tap(find.widgetWithText(ElevatedButton, 'Create'));
        await tester.pumpAndSettle();

        expect(api.createObligationCalls.single.ownerId, 'viewer-user');
      });
    },
  );

  testWidgets('reassigns work to another selected human principal', (
    tester,
  ) async {
    final api = FakeApi()
      ..dashboardConfigResult = const DashboardConfigDto(
        quotaProviders: {},
        userPrincipalId: 'viewer-user',
        users: [
          UserPrincipalDto(id: 'viewer-user', email: 'viewer@example.test'),
          UserPrincipalDto(
            id: 'colleague-user',
            email: 'colleague@example.test',
          ),
        ],
      );
    final store = DashboardStore(
      api: api,
      stream: FakeStream(),
      operatorDisplayName: 'Ada',
    );
    await store.refreshDashboardConfig();
    addTearDown(store.dispose);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              onPressed: () => showReassignObligationDialog(
                context,
                store,
                makeObligation('ob-1'),
              ),
              child: const Text('open'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    await tester.tap(find.byIcon(Icons.arrow_drop_down));
    await tester.pumpAndSettle();
    expect(find.text('Ada'), findsOneWidget);
    await tester.tap(find.text('colleague@example.test'));
    await tester.pumpAndSettle();
    expect(
      tester.widget<TextFormField>(find.byType(TextFormField).first).controller!.text,
      'colleague@example.test',
    );
    await tester.tap(find.widgetWithText(ElevatedButton, 'Reassign'));
    await tester.pumpAndSettle();

    expect(api.reassignCalls.single.ownerId, 'colleague-user');
    expect(store.ownerLabel('colleague-user'), 'colleague@example.test');
    expect(store.isHuman('colleague-user'), isTrue);
  });

  group('DashboardApi Obligation Write Methods', () {
    test('interruptActor sends no client-chosen acting principal', () async {
      Map<String, dynamic>? sentBody;
      final client = MockClient((req) async {
        expect(req.url.path, '/api/mesh/actors/actor-1/interrupt');
        sentBody = jsonDecode(req.body) as Map<String, dynamic>;
        return http.Response(jsonEncode({'ok': true}), 200);
      });
      final api = DashboardApi(
        client: client,
        base: Uri.parse('http://localhost:3000'),
      );

      await api.interruptActor('actor-1');

      // The server binds the acting principal.
      expect(sentBody, isEmpty);
    });
    test('reparentActor sends the root-control request', () async {
      final mockClient = MockClient((req) async {
        expect(req.url.path, '/api/mesh/actors/worker/reparent');
        expect(req.method, 'POST');
        expect(jsonDecode(req.body), {'parentId': 'steward'});
        return http.Response(jsonEncode({'ok': true}), 200);
      });
      final api = DashboardApi(
        client: mockClient,
        base: Uri.parse('http://localhost:3000'),
      );

      await api.reparentActor('worker', parentId: 'steward');
    });

    test(
      'createObligation sends POST with correct payload and returns ObligationDto',
      () async {
        final mockClient = MockClient((req) async {
          expect(req.url.path, '/api/mesh/obligations');
          expect(req.method, 'POST');
          final parsed = jsonDecode(req.body) as Map<String, dynamic>;
          expect(parsed['ownerId'], 'cloudy-porpoise');
          expect(parsed['title'], 'Test create');
          expect(parsed['intent'], 'Test create body');
          expect(parsed['priority'], 50.0);

          return http.Response(
            jsonEncode({
              'obligation': {
                'id': 'ob-new-1',
                'parentId': null,
                'ownerId': 'cloudy-porpoise',
                'title': 'Test create',
                'intent': 'Test create body',
                'externalRef': null,
                'status': 'ready',
                'priority': 50.0,
                'effectivePriority': 50.0,
                'prioritySourceId': 'ob-new-1',
              },
            }),
            201,
          );
        });

        final api = DashboardApi(
          client: mockClient,
          base: Uri.parse('http://localhost:3000'),
        );
        final result = await api.createObligation(
          ownerId: 'cloudy-porpoise',
          title: 'Test create',
          intent: 'Test create body',
          priority: 50.0,
        );

        expect(result.id, 'ob-new-1');
        expect(result.ownerId, 'cloudy-porpoise');
        expect(result.title, 'Test create');
        expect(result.heading, 'Test create');
        expect(result.effectivePriority, 50.0);
      },
    );

    test('setObligationStatus sends POST and transitions status', () async {
      final mockClient = MockClient((req) async {
        expect(req.url.path, '/api/mesh/obligations/ob-123/status');
        expect(req.method, 'POST');
        final parsed = jsonDecode(req.body) as Map<String, dynamic>;
        expect(parsed['status'], 'done');

        return http.Response(
          jsonEncode({
            'ok': true,
            'obligation': {
              'id': 'ob-123',
              'parentId': null,
              'ownerId': 'root',
              'intent': 'Discharged task',
              'externalRef': null,
              'status': 'done',
              'priority': 100.0,
              'effectivePriority': 100.0,
              'prioritySourceId': 'ob-123',
            },
          }),
          200,
        );
      });

      final api = DashboardApi(
        client: mockClient,
        base: Uri.parse('http://localhost:3000'),
      );
      final result = await api.setObligationStatus('ob-123', 'done');

      expect(result.id, 'ob-123');
      expect(result.status, 'done');
      expect(result.isDone, true);
    });

    test(
      'setObligationStatus sends the note and parses terminalNote back',
      () async {
        final mockClient = MockClient((req) async {
          final parsed = jsonDecode(req.body) as Map<String, dynamic>;
          expect(parsed['status'], 'cancelled');
          expect(parsed['note'], 'Superseded by #61.');

          return http.Response(
            jsonEncode({
              'ok': true,
              'obligation': {
                'id': 'ob-123',
                'parentId': null,
                'ownerId': 'root',
                'intent': 'Dropped task',
                'externalRef': null,
                'status': 'cancelled',
                'priority': 100.0,
                'effectivePriority': 100.0,
                'prioritySourceId': 'ob-123',
                'terminalNote': 'Superseded by #61.',
              },
            }),
            200,
          );
        });

        final api = DashboardApi(
          client: mockClient,
          base: Uri.parse('http://localhost:3000'),
        );
        final result = await api.setObligationStatus(
          'ob-123',
          'cancelled',
          note: 'Superseded by #61.',
        );

        expect(result.terminalNote, 'Superseded by #61.');
      },
    );

    test(
      'setObligationStatus omits a blank note rather than sending an empty reason',
      () async {
        final mockClient = MockClient((req) async {
          final parsed = jsonDecode(req.body) as Map<String, dynamic>;
          // Absent, not ''. The server records "no reason given" as null, and an
          // empty string would trip the column's own CHECK.
          expect(parsed.containsKey('note'), false);

          return http.Response(
            jsonEncode({
              'ok': true,
              'obligation': {
                'id': 'ob-123',
                'parentId': null,
                'ownerId': 'root',
                'intent': 'Quiet task',
                'externalRef': null,
                'status': 'done',
                'priority': 100.0,
                'effectivePriority': 100.0,
                'prioritySourceId': 'ob-123',
                'terminalNote': null,
              },
            }),
            200,
          );
        });

        final api = DashboardApi(
          client: mockClient,
          base: Uri.parse('http://localhost:3000'),
        );
        final result = await api.setObligationStatus(
          'ob-123',
          'done',
          note: '   ',
        );

        expect(result.terminalNote, isNull);
      },
    );

    test(
      'setObligationExternalRef sends the raw ref and parses the result',
      () async {
        final mockClient = MockClient((req) async {
          expect(req.url.path, '/api/mesh/obligations/ob-1/external-ref');
          final parsed = jsonDecode(req.body) as Map<String, dynamic>;
          // Sent verbatim: the grammar is the server's to define, and validating
          // it twice gives two places to disagree.
          expect(parsed['externalRef'], 'github:MEK-Org/rusa');
          return http.Response(
            jsonEncode({
              'ok': true,
              'obligation': {
                'id': 'ob-1',
                'ownerId': 'root',
                'title': 'Keep rusa releasable',
                'externalRef': {'key': 'github:MEK-Org/rusa'},
                'status': 'ready',
                'effectivePriority': 1.0,
              },
            }),
            200,
          );
        });

        final api = DashboardApi(
          client: mockClient,
          base: Uri.parse('http://localhost:3000'),
        );
        final result = await api.setObligationExternalRef(
          'ob-1',
          '  github:MEK-Org/rusa  ',
        );
        expect(result.externalRef, 'github:MEK-Org/rusa');
      },
    );

    test('a blank ref is sent as null, meaning unlink', () async {
      final mockClient = MockClient((req) async {
        final parsed = jsonDecode(req.body) as Map<String, dynamic>;
        expect(parsed['externalRef'], isNull);
        return http.Response(
          jsonEncode({
            'ok': true,
            'obligation': {
              'id': 'ob-1',
              'ownerId': 'root',
              'title': 'Unlinked',
              'externalRef': null,
              'status': 'ready',
              'effectivePriority': 1.0,
            },
          }),
          200,
        );
      });

      final api = DashboardApi(
        client: mockClient,
        base: Uri.parse('http://localhost:3000'),
      );
      expect(
        (await api.setObligationExternalRef('ob-1', '   ')).externalRef,
        isNull,
      );
    });

    test(
      'reorderObligation sends POST with previousId, nextId, and scope',
      () async {
        final mockClient = MockClient((req) async {
          expect(req.url.path, '/api/mesh/obligations/ob-target/reorder');
          expect(req.method, 'POST');
          final parsed = jsonDecode(req.body) as Map<String, dynamic>;
          expect(parsed['previousId'], 'ob-prev');
          expect(parsed['nextId'], 'ob-next');
          expect(parsed['scope'], 'subtree');

          return http.Response(
            jsonEncode({
              'ok': true,
              'obligation': {
                'id': 'ob-target',
                'parentId': null,
                'ownerId': 'root',
                'intent': 'Reordered',
                'externalRef': null,
                'status': 'ready',
                'priority': 150.0,
                'effectivePriority': 150.0,
                'prioritySourceId': 'ob-target',
              },
            }),
            200,
          );
        });

        final api = DashboardApi(
          client: mockClient,
          base: Uri.parse('http://localhost:3000'),
        );
        final result = await api.reorderObligation(
          'ob-target',
          previousId: 'ob-prev',
          nextId: 'ob-next',
          scope: 'subtree',
        );

        expect(result.id, 'ob-target');
        expect(result.effectivePriority, 150.0);
      },
    );

    test('reparentObligation sends POST with parentId', () async {
      final mockClient = MockClient((req) async {
        expect(req.url.path, '/api/mesh/obligations/ob-child/reparent');
        expect(req.method, 'POST');
        final parsed = jsonDecode(req.body) as Map<String, dynamic>;
        expect(parsed['parentId'], 'ob-new-parent');

        return http.Response(
          jsonEncode({
            'ok': true,
            'obligation': {
              'id': 'ob-child',
              'parentId': 'ob-new-parent',
              'ownerId': 'root',
              'intent': 'Reparented child',
              'externalRef': null,
              'status': 'ready',
              'priority': null,
              'effectivePriority': 200.0,
              'prioritySourceId': 'ob-new-parent',
            },
          }),
          200,
        );
      });

      final api = DashboardApi(
        client: mockClient,
        base: Uri.parse('http://localhost:3000'),
      );
      final result = await api.reparentObligation(
        'ob-child',
        parentId: 'ob-new-parent',
      );

      expect(result.id, 'ob-child');
      expect(result.parentId, 'ob-new-parent');
    });

    test('reassignObligation sends POST with the new owner', () async {
      final sent = <Object?>[];
      final mockClient = MockClient((req) async {
        expect(req.url.path, '/api/mesh/obligations/ob-owner/reassign');
        expect(req.method, 'POST');
        sent.add(jsonDecode(req.body));
        return http.Response(
          jsonEncode({
            'ok': true,
            'obligation': {
              'id': 'ob-owner',
              'parentId': null,
              'ownerId': '00000000-0000-4000-8000-000000000001',
              'intent': 'Reassigned task',
              'externalRef': null,
              'status': 'ready',
              'priority': 100.0,
              'effectivePriority': 100.0,
              'prioritySourceId': 'ob-owner',
            },
          }),
          200,
        );
      });
      final api = DashboardApi(
        client: mockClient,
        base: Uri.parse('http://localhost:3000'),
      );
      final result = await api.reassignObligation(
        'ob-owner',
        ownerId: '00000000-0000-4000-8000-000000000001',
      );
      expect(result.ownerId, '00000000-0000-4000-8000-000000000001');

      // An optional message (#941) is sent when present and omitted when blank.
      await api.reassignObligation(
        'ob-owner',
        ownerId: '00000000-0000-4000-8000-000000000001',
        message: 'Please answer seat 2.',
      );
      await api.reassignObligation('ob-owner', ownerId: '00000000-0000-4000-8000-000000000001', message: '   ');
      expect(sent, [
        {'ownerId': '00000000-0000-4000-8000-000000000001'},
        {'ownerId': '00000000-0000-4000-8000-000000000001', 'message': 'Please answer seat 2.'},
        {'ownerId': '00000000-0000-4000-8000-000000000001'},
      ]);
    });
  });

  group('WorkTab Interactive Write UI', () {
    late FakeApi api;
    late DashboardStore store;

    setUp(() async {
      api = FakeApi();
      final stream = FakeStream();
      store = DashboardStore(
        api: api,
        stream: stream,
        quotaCache: FakeQuotaCache(),
        treePreferencesCache: FakeTreePreferencesCache(),
      );
      await store.refreshDashboardConfig();
    });

    testWidgets(
      'renders work tab with obligation tree and interactive action buttons',
      (tester) async {
        tester.view.physicalSize = const Size(1280, 900);
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetDevicePixelRatio);
        addTearDown(tester.view.resetPhysicalSize);

        final ob1 = makeObligation(
          'ob-root-1',
          intent: 'Root Feature',
          status: 'ready',
        );
        final ob2 = makeObligation(
          'ob-child-1',
          parentId: 'ob-root-1',
          intent: 'Child Task',
          status: 'ready',
        );
        api.obligationsResult = [ob1, ob2];

        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: WorkTab(store: store, onSelectView: (_) {}),
            ),
          ),
        );

        await tester.pumpAndSettle();

        expect(find.text('WORK QUEUE'), findsOneWidget);
        expect(find.text('Root Feature'), findsOneWidget);
        expect(find.byTooltip('New Root Obligation'), findsOneWidget);

        // Tap on the root obligation in the tree
        await tester.tap(find.text('Root Feature'));
        await tester.pumpAndSettle();

        // Check detail view sections
        expect(find.text('OBLIGATION ACTIONS'), findsNothing);
        expect(find.text('ob-root-1'), findsNothing);
        expect(find.text('Reparent...'), findsNothing);
        expect(find.byTooltip('Mark Done'), findsOneWidget);
        expect(find.byTooltip('Cancel Obligation'), findsOneWidget);
        expect(find.byTooltip('Reassign obligation'), findsOneWidget);
        expect(find.byTooltip('Add child obligation'), findsOneWidget);

        // Tap Mark Done and confirm dialog
        await tester.tap(find.byTooltip('Mark Done'));
        await tester.pumpAndSettle();

        expect(find.text('Mark Done Obligation?'), findsOneWidget);
        // Confirm the action
        await tester.tap(
          find.descendant(
            of: find.byType(AlertDialog),
            matching: find.widgetWithText(ElevatedButton, 'Mark Done'),
          ),
        );
        await tester.pumpAndSettle();

        // Verify the status transition was recorded in the api
        expect(api.statusCalls.length, 1);
        expect(api.statusCalls.first.id, 'ob-root-1');
        expect(api.statusCalls.first.status, 'done');
        // No reason typed is no reason recorded, not an empty one.
        expect(api.statusCalls.first.note, isNull);
      },
    );

    testWidgets('carries the operator\'s typed reason through to the API', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);

      api.obligationsResult = [
        makeObligation('ob-root-1', intent: 'Root Feature', status: 'ready'),
      ];

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: WorkTab(store: store, onSelectView: (_) {}),
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.text('Root Feature'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Cancel Obligation'));
      await tester.pumpAndSettle();

      // Disambiguated non-destructive and destructive action labels (#508)
      expect(
        find.descendant(
          of: find.byType(AlertDialog),
          matching: find.widgetWithText(TextButton, 'Dismiss'),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: find.byType(AlertDialog),
          matching: find.widgetWithText(ElevatedButton, 'Confirm cancellation'),
        ),
        findsOneWidget,
      );
      // No ambiguous duplicate 'Cancel' action in the cancellation confirmation panel
      expect(
        find.descendant(
          of: find.byType(AlertDialog),
          matching: find.widgetWithText(Widget, 'Cancel'),
        ),
        findsNothing,
      );

      await tester.enterText(
        find.descendant(
          of: find.byType(AlertDialog),
          matching: find.byType(TextField),
        ),
        'Superseded by the ancestry projection.',
      );
      await tester.tap(
        find.descendant(
          of: find.byType(AlertDialog),
          matching: find.widgetWithText(ElevatedButton, 'Confirm cancellation'),
        ),
      );
      await tester.pumpAndSettle();

      expect(api.statusCalls.single.status, 'cancelled');
      expect(
        api.statusCalls.single.note,
        'Superseded by the ancestry projection.',
      );
    });

    testWidgets(
      'cancellation confirmation panel dismiss action clears without mutating (#508)',
      (tester) async {
        tester.view.physicalSize = const Size(1280, 900);
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetDevicePixelRatio);
        addTearDown(tester.view.resetPhysicalSize);

        api.obligationsResult = [
          makeObligation('ob-root-dismiss', intent: 'Dismiss Test', status: 'ready'),
        ];

        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: WorkTab(store: store, onSelectView: (_) {}),
            ),
          ),
        );
        await tester.pumpAndSettle();

        await tester.tap(find.text('Dismiss Test'));
        await tester.pumpAndSettle();
        await tester.tap(find.byTooltip('Cancel Obligation'));
        await tester.pumpAndSettle();

        expect(find.text('Cancel Obligation?'), findsOneWidget);
        expect(
          find.descendant(
            of: find.byType(AlertDialog),
            matching: find.widgetWithText(TextButton, 'Dismiss'),
          ),
          findsOneWidget,
        );

        // Tap Dismiss
        await tester.tap(
          find.descendant(
            of: find.byType(AlertDialog),
            matching: find.widgetWithText(TextButton, 'Dismiss'),
          ),
        );
        await tester.pumpAndSettle();

        // Dialog dismissed, no status change recorded
        expect(find.byType(AlertDialog), findsNothing);
        expect(api.statusCalls, isEmpty);
      },
    );

    group('Command/Ctrl+Enter submits the status dialogs (#768)', () {
      // The platform's submit modifier: Command on Apple, Ctrl elsewhere.
      LogicalKeyboardKey submitModifier() =>
          defaultTargetPlatform == TargetPlatform.macOS
              ? LogicalKeyboardKey.metaLeft
              : LogicalKeyboardKey.controlLeft;

      /// Whether the framework handled [key]; an unhandled key goes on to the
      /// platform's text input.
      Future<bool> pressWith(
        WidgetTester tester,
        LogicalKeyboardKey modifier,
        LogicalKeyboardKey key,
      ) async {
        await tester.sendKeyDownEvent(modifier);
        final handled = await tester.sendKeyEvent(key);
        await tester.sendKeyUpEvent(modifier);
        return handled;
      }

      Future<void> openDialog(WidgetTester tester, String tooltip) async {
        tester.view.physicalSize = const Size(1280, 900);
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetDevicePixelRatio);
        addTearDown(tester.view.resetPhysicalSize);
        api.obligationsResult = [
          makeObligation('ob-key-1', intent: 'Shortcut Target', status: 'ready'),
        ];
        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: WorkTab(store: store, onSelectView: (_) {}),
            ),
          ),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('Shortcut Target'));
        await tester.pumpAndSettle();
        await tester.tap(find.byTooltip(tooltip));
        await tester.pumpAndSettle();
        expect(find.byType(AlertDialog), findsOneWidget);
      }

      Finder noteField() => find.descendant(
            of: find.byType(AlertDialog),
            matching: find.byType(TextField),
          );

      for (final (tooltip, status) in [
        ('Mark Done', 'done'),
        ('Cancel Obligation', 'cancelled'),
      ]) {
        testWidgets(
          '$tooltip: shortcut submits the typed note; plain Enter stays a newline',
          (tester) async {
            await openDialog(tester, tooltip);
            await tester.enterText(noteField(), 'Shipped behind the flag.');

            // The test harness has no platform text input to type the newline.
            // Plain Enter left unhandled by the framework is what the platform
            // then inserts into the field; a handled one would never reach it.
            expect(await tester.sendKeyEvent(LogicalKeyboardKey.enter), isFalse);
            await tester.pumpAndSettle();
            expect(find.byType(AlertDialog), findsOneWidget);
            expect(api.statusCalls, isEmpty);
            // The newline the platform inserts, standing in for it.
            const multiline = 'Shipped behind the flag.\nFlag removal tracked separately.';
            tester.testTextInput.updateEditingValue(
              const TextEditingValue(
                text: multiline,
                selection: TextSelection.collapsed(offset: multiline.length),
              ),
            );
            await tester.pump();

            expect(
              await pressWith(tester, submitModifier(), LogicalKeyboardKey.enter),
              isTrue,
            );
            await tester.pumpAndSettle();

            expect(find.byType(AlertDialog), findsNothing);
            expect(api.statusCalls.single.id, 'ob-key-1');
            expect(api.statusCalls.single.status, status);
            expect(api.statusCalls.single.note, multiline);
          },
          variant: TargetPlatformVariant.only(TargetPlatform.macOS),
        );

        testWidgets(
          '$tooltip: Ctrl+Enter submits off Apple platforms',
          (tester) async {
            await openDialog(tester, tooltip);
            await pressWith(tester, submitModifier(), LogicalKeyboardKey.enter);
            await tester.pumpAndSettle();

            expect(find.byType(AlertDialog), findsNothing);
            expect(api.statusCalls.single.status, status);
            expect(api.statusCalls.single.note, isNull);
          },
          variant: const TargetPlatformVariant(
            {TargetPlatform.linux, TargetPlatform.windows},
          ),
        );
      }

      testWidgets(
        'the other platform\'s modifier does not submit',
        (tester) async {
          await openDialog(tester, 'Mark Done');
          final wrong = defaultTargetPlatform == TargetPlatform.macOS
              ? LogicalKeyboardKey.controlLeft
              : LogicalKeyboardKey.metaLeft;
          await pressWith(tester, wrong, LogicalKeyboardKey.enter);
          await tester.pumpAndSettle();

          expect(find.byType(AlertDialog), findsOneWidget);
          expect(api.statusCalls, isEmpty);
        },
        variant: const TargetPlatformVariant(
          {TargetPlatform.macOS, TargetPlatform.linux},
        ),
      );

      testWidgets(
        'a held or doubled shortcut submits once and leaves the page in place',
        (tester) async {
          await openDialog(tester, 'Cancel Obligation');
          await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
          await tester.sendKeyDownEvent(LogicalKeyboardKey.enter);
          await tester.sendKeyRepeatEvent(LogicalKeyboardKey.enter);
          await tester.sendKeyUpEvent(LogicalKeyboardKey.enter);
          // A second press lands while the dialog is still animating out.
          await tester.sendKeyEvent(LogicalKeyboardKey.enter);
          await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
          await tester.pumpAndSettle();

          expect(api.statusCalls.length, 1);
          expect(find.byType(AlertDialog), findsNothing);
          // The route under the dialog was not popped by the second press.
          expect(find.text('WORK QUEUE'), findsOneWidget);
        },
        variant: TargetPlatformVariant.only(TargetPlatform.linux),
      );

      testWidgets(
        'does not submit while the IME is composing',
        (tester) async {
          await openDialog(tester, 'Mark Done');
          await tester.showKeyboard(noteField());
          tester.testTextInput.updateEditingValue(
            const TextEditingValue(
              text: 'かんじ',
              selection: TextSelection.collapsed(offset: 3),
              composing: TextRange(start: 0, end: 3),
            ),
          );
          await tester.pump();

          await pressWith(tester, LogicalKeyboardKey.controlLeft, LogicalKeyboardKey.enter);
          await tester.pumpAndSettle();
          expect(find.byType(AlertDialog), findsOneWidget);
          expect(api.statusCalls, isEmpty);

          // Composition committed: the shortcut submits the settled text.
          tester.testTextInput.updateEditingValue(
            const TextEditingValue(
              text: '漢字',
              selection: TextSelection.collapsed(offset: 2),
            ),
          );
          await tester.pump();
          await pressWith(tester, LogicalKeyboardKey.controlLeft, LogicalKeyboardKey.enter);
          await tester.pumpAndSettle();
          expect(api.statusCalls.single.note, '漢字');
        },
        variant: TargetPlatformVariant.only(TargetPlatform.linux),
      );
    });


    testWidgets('shows why a terminal obligation ended', (tester) async {
      final done = makeObligation(
        'ob-done-1',
        intent: 'Pick a stack',
        ownerId: '00000000-0000-4000-8000-000000000001',
        status: 'done',
        terminalNote: 'Flutter — the tooling is already wired here.',
      );

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ObligationRow(obligation: done, store: store),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Completed because:'), findsOneWidget);
      expect(
        find.text('Flutter — the tooling is already wired here.'),
        findsOneWidget,
      );
    });

    testWidgets('says nothing about a reason when none was recorded', (
      tester,
    ) async {
      final cancelled = makeObligation(
        'ob-quiet',
        intent: 'Dropped',
        status: 'cancelled',
      );

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ObligationRow(obligation: cancelled, store: store),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Cancelled because:'), findsNothing);
    });

    testWidgets('owner panel labels the category instead of repeating the id', (
      tester,
    ) async {
      await store.refreshDashboardConfig();
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);

      // Neither owner is a live actor this dashboard knows, so the panel's
      // primary line falls back to the raw id. Printing the id again beneath it
      // says nothing and drops the cue the old `Kind: ACTOR` line carried.
      final operatorOwned = makeObligation(
        'ob-op',
        ownerId: '00000000-0000-4000-8000-000000000001',
        intent: 'Operator Work',
      );
      final ghostOwned = makeObligation(
        'ob-ghost',
        ownerId: 'actor-ghost',
        intent: 'Ghost Work',
      );
      api.obligationsResult = [operatorOwned, ghostOwned];

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: WorkTab(store: store, onSelectView: (_) {}),
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.text('Operator Work'));
      await tester.pumpAndSettle();
      expect(find.text('Owner'), findsOneWidget);
      expect(find.text('Operator'), findsOneWidget);

      await tester.tap(find.text('Ghost Work'));
      await tester.pumpAndSettle();
      expect(find.text('Unknown actor'), findsOneWidget);
      expect(find.text('Owner'), findsOneWidget);
    });

    testWidgets('opens the external-ref dialog and unlinks through the API', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);

      api.obligationsResult = [
        makeObligation(
          'ob-linked',
          intent: 'Linked work',
          externalRef: 'github:MEK-Org/rusa/issues/33',
        ),
      ];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: WorkTab(store: store, onSelectView: (_) {}),
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.text('Linked work'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Change or unlink'));
      await tester.pumpAndSettle();
      expect(find.text('External Reference'), findsOneWidget);

      await tester.enterText(find.byType(TextField), '');
      await tester.tap(find.widgetWithText(ElevatedButton, 'Save'));
      await tester.pumpAndSettle();

      expect(api.externalRefCalls.single.id, 'ob-linked');
      expect(api.externalRefCalls.single.ref, '');
      expect(find.text('External Reference'), findsNothing);
    });

    testWidgets(
      'keeps the external-ref dialog open and shows the server error',
      (tester) async {
        tester.view.physicalSize = const Size(1280, 900);
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetDevicePixelRatio);
        addTearDown(tester.view.resetPhysicalSize);

        api.externalRefError = StateError(
          'external ref must name a GitHub target',
        );
        api.obligationsResult = [
          makeObligation('ob-linkable', intent: 'Linkable work'),
        ];
        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: WorkTab(store: store, onSelectView: (_) {}),
            ),
          ),
        );
        await tester.pumpAndSettle();

        await tester.tap(find.text('Linkable work'));
        await tester.pumpAndSettle();
        await tester.tap(find.byTooltip('Link an issue, PR or repo'));
        await tester.pumpAndSettle();
        await tester.enterText(
          find.byType(TextField),
          'github:MEK-Org/rusa/comments/9',
        );
        await tester.tap(find.widgetWithText(ElevatedButton, 'Save'));
        await tester.pumpAndSettle();

        expect(find.text('External Reference'), findsOneWidget);
        expect(
          find.text('Bad state: external ref must name a GitHub target'),
          findsOneWidget,
        );
      },
    );

    testWidgets(
      'does not offer external-ref editing for a terminal obligation',
      (tester) async {
        tester.view.physicalSize = const Size(1280, 900);
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetDevicePixelRatio);
        addTearDown(tester.view.resetPhysicalSize);

        api.obligationsResult = [
          makeObligation(
            'ob-done',
            intent: 'Finished work',
            externalRef: 'github:MEK-Org/rusa',
            status: 'done',
          ),
        ];
        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: WorkTab(store: store, onSelectView: (_) {}),
            ),
          ),
        );
        await tester.pumpAndSettle();

        await tester.tap(find.byTooltip('Show Done'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Finished work'));
        await tester.pumpAndSettle();

        expect(find.byTooltip('View reference context'), findsOneWidget);
        expect(find.byTooltip('Change or unlink'), findsNothing);
        expect(find.byTooltip('Link an issue, PR or repo'), findsNothing);
      },
    );

    testWidgets('allows creating a new root obligation from sidebar', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);

      api.obligationsResult = [];

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: WorkTab(store: store, onSelectView: (_) {}),
          ),
        ),
      );

      await tester.pumpAndSettle();

      // Tap the + button in sidebar
      await tester.tap(find.byTooltip('New Root Obligation'));
      await tester.pumpAndSettle();

      expect(find.text('Create Root Obligation'), findsOneWidget);

      // Fields in order: title, intent (body), owner.
      await tester.enterText(
        find.byType(TextFormField).at(0),
        'Brand New Root Task',
      );
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byType(TextFormField).at(1),
        'What should become true when this is done.',
      );
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextFormField).at(2), 'root');
      await tester.pumpAndSettle();

      // Tap Create
      await tester.tap(find.widgetWithText(ElevatedButton, 'Create'));
      await tester.pumpAndSettle();

      expect(api.createObligationCalls.length, 1);
      expect(api.createObligationCalls.first.title, 'Brand New Root Task');
      expect(
        api.createObligationCalls.first.intent,
        'What should become true when this is done.',
      );
      expect(api.createObligationCalls.first.parentId, null);
    });

    testWidgets('an empty body is sent as no body, not as an empty string', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: WorkTab(store: store, onSelectView: (_) {}),
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.byTooltip('New Root Obligation'));
      await tester.pumpAndSettle();

      // Title only — a heading with no body is a legitimate obligation, and is
      // the cheap shape the interview flow depends on.
      await tester.enterText(find.byType(TextFormField).at(0), 'Game Type');
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextFormField).at(2), 'root');
      await tester.pumpAndSettle();

      await tester.tap(find.widgetWithText(ElevatedButton, 'Create'));
      await tester.pumpAndSettle();

      expect(api.createObligationCalls.single.title, 'Game Type');
      expect(api.createObligationCalls.single.intent, isNull);
    });

    testWidgets(
      'uses edge drops to persist sibling neighbors and center drops to reparent',
      (tester) async {
        tester.view.physicalSize = const Size(1280, 900);
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetDevicePixelRatio);
        addTearDown(tester.view.resetPhysicalSize);

        final root = makeObligation('root', intent: 'Root', status: 'ready');
        final first = makeObligation(
          'first',
          parentId: 'root',
          ownerId: 'actor-a',
          intent: 'First child',
        );
        final second = makeObligation(
          'second',
          parentId: 'root',
          ownerId: 'actor-a',
          intent: 'Second child',
        );
        final third = makeObligation(
          'third',
          parentId: 'root',
          ownerId: 'actor-a',
          intent: 'Third child',
        );
        // This is intentionally not a sibling of the rows being dragged.
        // The reorder endpoint validates neighbors against the owner's whole
        // ready queue, so a visual sibling insertion must use it as a bound.
        final interleaved = makeObligation(
          'interleaved',
          ownerId: 'actor-a',
          intent: 'Separate root',
        );
        api.obligationsResult = [root, first, interleaved, second, third];
        store.saveWorkExpanded({'root'});

        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: WorkTab(store: store, onSelectView: (_) {}),
            ),
          ),
        );

        await tester.pumpAndSettle();

        final secondDraggable = find.widgetWithText(
          Draggable<ObligationDto>,
          'Second child',
        );
        final firstTarget = find.widgetWithText(
          DragTarget<ObligationDto>,
          'First child',
        );
        expect(secondDraggable, findsOneWidget);
        expect(firstTarget, findsOneWidget);

        final reorder = await tester.startGesture(
          tester.getCenter(secondDraggable),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await reorder.moveTo(
          tester.getTopLeft(firstTarget) + const Offset(20, 3),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await reorder.up();
        await tester.pumpAndSettle();

        expect(api.reorderCalls, hasLength(1));
        expect(api.reorderCalls.single, (
          id: 'second',
          previousId: null,
          nextId: 'first',
          scope: 'subtree',
        ));

        final thirdDraggable = find.widgetWithText(
          Draggable<ObligationDto>,
          'Third child',
        );
        final afterFirst = await tester.startGesture(
          tester.getCenter(thirdDraggable),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await afterFirst.moveTo(
          tester.getBottomLeft(firstTarget) + const Offset(20, -3),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await afterFirst.up();
        await tester.pumpAndSettle();

        expect(api.reorderCalls.last, (
          id: 'third',
          previousId: 'first',
          nextId: 'interleaved',
          scope: 'subtree',
        ));

        final reparent = await tester.startGesture(
          tester.getCenter(thirdDraggable),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await reparent.moveTo(tester.getCenter(firstTarget));
        await tester.pump(const Duration(milliseconds: 50));
        await reparent.up();
        await tester.pumpAndSettle();

        expect(api.reparentCalls, [(id: 'third', parentId: 'first')]);
      },
    );

    testWidgets(
      'rejects dropping an ancestor onto its descendant but allows promotion',
      (tester) async {
        tester.view.physicalSize = const Size(1280, 900);
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetDevicePixelRatio);
        addTearDown(tester.view.resetPhysicalSize);

        final root = makeObligation('root', intent: 'Root');
        final parent = makeObligation(
          'parent',
          parentId: 'root',
          intent: 'Parent',
        );
        final child = makeObligation(
          'child',
          parentId: 'parent',
          intent: 'Child',
        );
        api.obligationsResult = [root, parent, child];
        store.saveWorkExpanded({'root', 'parent'});

        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: WorkTab(store: store, onSelectView: (_) {}),
            ),
          ),
        );
        await tester.pumpAndSettle();

        final parentDraggable = find.widgetWithText(
          Draggable<ObligationDto>,
          'Parent',
        );
        final childTarget = find.widgetWithText(
          DragTarget<ObligationDto>,
          'Child',
        );
        final rootTarget = find.widgetWithText(
          DragTarget<ObligationDto>,
          'Root',
        );

        final cycle = await tester.startGesture(
          tester.getCenter(parentDraggable),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await cycle.moveTo(tester.getCenter(childTarget));
        await tester.pump(const Duration(milliseconds: 50));
        await cycle.up();
        await tester.pumpAndSettle();
        expect(api.reparentCalls, isEmpty);

        final childDraggable = find.widgetWithText(
          Draggable<ObligationDto>,
          'Child',
        );
        final promote = await tester.startGesture(
          tester.getCenter(childDraggable),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await promote.moveTo(tester.getCenter(rootTarget));
        await tester.pump(const Duration(milliseconds: 50));
        await promote.up();
        await tester.pumpAndSettle();

        expect(api.reparentCalls, [(id: 'child', parentId: 'root')]);
      },
    );

    testWidgets(
      'reparents a ready root under a waiting parent entered from above',
      (tester) async {
        tester.view.physicalSize = const Size(1280, 900);
        tester.view.devicePixelRatio = 1.0;
        addTearDown(tester.view.resetDevicePixelRatio);
        addTearDown(tester.view.resetPhysicalSize);

        // The reported topology: a ready root listed directly above a live
        // waiting parent whose own child keeps it waiting. The waiting row
        // can be landed on but never reordered against, and dragging down
        // into it crosses its top quarter before reaching its middle.
        final warn = makeObligation(
          'warn',
          ownerId: 'actor-a',
          intent: 'Warn on legacy voice gaps',
        );
        final walkie = makeObligation(
          'walkie',
          ownerId: 'actor-b',
          status: 'waiting',
          intent: 'Walkie Talkie Mode',
        );
        final finish = makeObligation(
          'finish',
          parentId: 'walkie',
          ownerId: 'actor-b',
          intent: 'Finish ElevenLabs voice PR',
        );
        api.obligationsResult = [warn, walkie, finish];
        store.saveWorkExpanded({'walkie'});

        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: WorkTab(store: store, onSelectView: (_) {}),
            ),
          ),
        );
        await tester.pumpAndSettle();

        final warnDraggable = find.widgetWithText(
          Draggable<ObligationDto>,
          'Warn on legacy voice gaps',
        );
        final walkieTarget = find.widgetWithText(
          DragTarget<ObligationDto>,
          'Walkie Talkie Mode',
        );
        expect(warnDraggable, findsOneWidget);
        expect(walkieTarget, findsOneWidget);

        final reparent = await tester.startGesture(
          tester.getCenter(warnDraggable),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await reparent.moveTo(
          tester.getTopLeft(walkieTarget) + const Offset(20, 3),
        );
        await tester.pump(const Duration(milliseconds: 50));
        // The top quarter is a reorder zone the waiting row rejects, so no
        // insertion rule may be drawn there and nothing may be requested.
        await reparent.up();
        await tester.pumpAndSettle();
        expect(api.reorderCalls, isEmpty);
        expect(api.reparentCalls, isEmpty);

        final landed = await tester.startGesture(
          tester.getCenter(warnDraggable),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await landed.moveTo(
          tester.getTopLeft(walkieTarget) + const Offset(20, 3),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await landed.moveTo(tester.getCenter(walkieTarget));
        await tester.pump(const Duration(milliseconds: 50));
        await landed.up();
        await tester.pumpAndSettle();

        expect(api.reorderCalls, isEmpty);
        expect(api.reparentCalls, [(id: 'warn', parentId: 'walkie')]);
      },
    );
  });

  group('InboxTab Interactive Write UI', () {
    late FakeApi api;
    late DashboardStore store;

    setUp(() async {
      api = FakeApi();
      final stream = FakeStream();
      store = DashboardStore(
        api: api,
        stream: stream,
        quotaCache: FakeQuotaCache(),
        treePreferencesCache: FakeTreePreferencesCache(),
      );
      await store.refreshDashboardConfig();
    });

    testWidgets('renders ready obligations with reorder controls and actions', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);

      final ob1 = makeObligation(
        'ob-1',
        ownerId: 'actor-a',
        intent: 'First Ready',
        effectivePriority: 10.0,
      );
      final ob2 = makeObligation(
        'ob-2',
        ownerId: 'actor-a',
        intent: 'Second Ready',
        effectivePriority: 20.0,
      );
      api.obligationsResult = [ob1, ob2];

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: InboxTab(
              actorId: 'actor-a',
              store: store,
              onSelectView: (_) {},
            ),
          ),
        ),
      );

      await tester.pumpAndSettle();

      expect(find.text('Ready Obligations'), findsOneWidget);
      expect(find.text('First Ready'), findsOneWidget);
      expect(find.text('Second Ready'), findsOneWidget);
      expect(find.text('New Obligation'), findsOneWidget);

      // Reorder: Move second item up
      final moveUpButtons = find.byTooltip('Move Up in Priority');
      expect(moveUpButtons, findsNWidgets(2));

      // The second item's Move Up button is active
      await tester.tap(moveUpButtons.last);
      await tester.pumpAndSettle();

      expect(api.reorderCalls.length, 1);
      expect(api.reorderCalls.first.id, 'ob-2');
      expect(api.reorderCalls.first.previousId, null);
      expect(api.reorderCalls.first.nextId, 'ob-1');
    });
  });
}
