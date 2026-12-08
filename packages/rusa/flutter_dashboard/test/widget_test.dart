import 'dart:async';

import 'package:flutter/material.dart'; // ignore: deprecated_member_use
import 'package:flutter_test/flutter_test.dart';
import 'package:rusa_dashboard/api.dart';
import 'package:rusa_dashboard/models.dart';
import 'package:rusa_dashboard/store.dart';
import 'package:rusa_dashboard/theme.dart';
import 'package:rusa_dashboard/widgets/actor_tree.dart';
import 'package:rusa_dashboard/widgets/avatar.dart';
import 'package:rusa_dashboard/widgets/brand_mark.dart';
import 'package:rusa_dashboard/widgets/detail_panel.dart';
import 'package:rusa_dashboard/widgets/header.dart';
import 'package:rusa_dashboard/widgets/live_output_tab.dart';
import 'package:rusa_dashboard/widgets/quota_tooltip.dart';

import 'fakes.dart';

String _tooltipMessage(Tooltip tooltip) {
  if (tooltip.message != null) return tooltip.message!;
  final rich = tooltip.richMessage;
  if (rich is WidgetSpan && rich.child is QuotaTooltip) {
    return (rich.child as QuotaTooltip).toPlainText();
  }
  return '';
}

// The store does real async I/O (Futures + broadcast streams) and the dashboard
// has always-running animations (blinking cursor). So we drive each test
// inside tester.runAsync (real async zone) and pump fixed durations rather than
// pumpAndSettle (which would never settle against the repeating animations).

Widget _harness(DashboardStore store) => MaterialApp(
  home: Scaffold(
    body: Row(
      children: [
        ActorTree(store: store),
        Expanded(child: DetailPanel(store: store)),
      ],
    ),
  ),
);

// resetAtIso is null throughout this fixture, so `quotaScheduleColor` always
// takes its "can't resolve a schedule position" fallback path — the ring
// colors below are deterministic (quota-only thresholds), independent of the
// wall clock the widget test happens to run at. Schedule-aware coloring with
// a resolvable `resetAtIso` is covered directly (no widget pump needed) by the
// `quotaScheduleColor` group further down.
QuotaSnapshotDto _quotaSnapshot() => const QuotaSnapshotDto(
  generatedAt: '2026-07-09T00:00:00.000Z',
  providers: [
    ProviderQuotaDto(
      provider: 'claude',
      status: 'available',
      usedPercent: 3,
      tier: null,
      message: null,
      windows: [
        QuotaWindowDto(
          id: 'session',
          label: 'Session',
          usedPercent: 32,
          status: 'available',
          headline: false,
          windowMs: 18000000,
        ),
        QuotaWindowDto(
          id: 'weekly',
          label: 'Weekly',
          usedPercent: 3,
          status: 'available',
          headline: true,
          windowMs: 604800000,
        ),
      ],
    ),
    ProviderQuotaDto(
      provider: 'codex',
      status: 'available',
      usedPercent: 41,
      tier: null,
      message: null,
      windows: [
        QuotaWindowDto(
          id: 'five_hour',
          label: '5h',
          usedPercent: 12,
          status: 'available',
          headline: false,
          windowMs: 18000000,
        ),
        QuotaWindowDto(
          id: 'weekly',
          label: 'Weekly',
          usedPercent: 90,
          status: 'available',
          headline: true,
          windowMs: 604800000,
        ),
      ],
    ),
    ProviderQuotaDto(
      provider: 'agy',
      status: 'available',
      usedPercent: 65,
      tier: null,
      message: null,
      windows: [
        QuotaWindowDto(
          id: 'weekly',
          label: 'Weekly',
          usedPercent: 50,
          status: 'available',
          headline: true,
          windowMs: 604800000,
        ),
        QuotaWindowDto(
          id: 'five_hour',
          label: '5h',
          usedPercent: 8,
          status: 'available',
          headline: false,
          windowMs: 18000000,
        ),
      ],
    ),
  ],
);

class _EventsLogFakeApi extends FakeApi {
  _EventsLogFakeApi() {
    threadsResult = [
      makeThread('root', created: 't0'),
      makeThread('a', parent: 'root', created: 't1'),
      makeThread('b', parent: 'root', created: 't2'),
    ];
  }

  @override
  Future<EventPage> fetchEvents({
    List<String>? actors,
    String? since,
    List<String>? kinds,
    int? before,
    int limit = 50,
    bool conversation = false,
    String? order,
  }) async {
    return EventPage(
      events: [
        makeEvent(
          'e1',
          'message_sent',
          actor: 'a',
          detail: 'a6bf1ca9-43eb-466d-a06d-3a08e4f09605',
          body: 'Please check the dashboard event log.',
          payload: '{"messageId": "m1", "to": "b"}',
        ),
        makeEvent(
          'e2',
          'message_received',
          actor: 'a',
          detail: 'd1411b1f-ec2e-498a-b140-cafc2049ba22',
          body: 'I will check it now.',
          payload: '{"messageId": "m2", "from": "b"}',
        ),
        makeEvent(
          'e3',
          'actor_spawned',
          actor: 'a',
          payload: '{"parentId": "b"}',
        ),
        makeEvent(
          'e4',
          'handle_granted',
          actor: 'a',
          payload: '{"handleId": "b"}',
        ),
      ],
      nextCursor: null,
    );
  }
}

void main() {
  testWidgets('clears a provider hold from the hierarchy control', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [makeThread('root', created: 't0')]
        ..rootControlProviders = ['codex'];
      final store = DashboardStore(api: api, stream: FakeStream());
      addTearDown(store.dispose);
      await store.init();
      await tester.pumpWidget(_harness(store));

      await tester.tap(find.byTooltip('Clear availability holds'));
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.text('Clear availability holds'), findsOneWidget);
      expect(
        find.text('Restore a held provider or selected model lanes.'),
        findsOneWidget,
      );

      await tester.enterText(
        find.widgetWithText(
          TextFormField,
          'Models (optional, comma-separated)',
        ),
        'gpt-5.6, gpt-5.7',
      );
      await tester.tap(find.widgetWithText(FilledButton, 'Clear'));
      await tester.pump(const Duration(milliseconds: 100));

      final clear = api.rootHoldClearCalls.single;
      expect(clear.provider, 'codex');
      expect(clear.models, ['gpt-5.6', 'gpt-5.7']);
      expect(find.text('Cleared 2 active availability holds.'), findsOneWidget);
    });
  });

  testWidgets('spawns a root child from the hierarchy control', (tester) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [makeThread('root', created: 't0')];
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();
      await tester.pumpWidget(_harness(store));

      await tester.tap(find.byTooltip('Spawn actor'));
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.text('Spawn actor'), findsOneWidget);

      await tester.enterText(
        find.widgetWithText(TextFormField, 'Title'),
        'Context evaluator',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, 'Charter'),
        'Evaluate portable context continuity',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, 'Model'),
        'gemini-3.5-flash-medium',
      );
      await tester.tap(find.widgetWithText(FilledButton, 'Spawn'));
      await tester.pump(const Duration(milliseconds: 100));

      expect(api.rootSpawnCalls.single, (
        charter: 'Evaluate portable context continuity',
        title: 'Context evaluator',
        provider: 'agy',
        model: 'gemini-3.5-flash-medium',
        // The ordinary spawn dialog never sends the field: the server keeps
        // the sandboxed default.
        unsandboxed: null,
      ));
      expect(store.primary.value, 'spawned-child');
      await store.dispose();
    });
  });

  testWidgets('renders the actor tree with handles and selects on tap', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread('a', parent: 'root', created: 't1'),
        ];
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));

      // Tree shows handles (not raw UUIDs).
      expect(find.text('root-handle'), findsOneWidget);
      expect(find.text('a-handle'), findsOneWidget);
      // Nothing selected yet → detail prompts for a selection.
      expect(find.text('Select an actor from the tree.'), findsOneWidget);

      // Click an actor → primary; detail header shows handle, UUID, and tabs.
      await tester.tap(find.text('a-handle'));
      await tester.pump(const Duration(milliseconds: 50));

      expect(store.selection.value, {'a'});
      expect(find.text('a'), findsWidgets); // UUID in the detail header
      expect(find.text('Chat'), findsOneWidget);
      expect(find.text('Events Log'), findsOneWidget);
      expect(find.text('Live Output'), findsOneWidget);
      expect(find.byType(TextField), findsOneWidget);

      await store.dispose();
    });
  });

  testWidgets(
    'live output never lays out the whole retained tail as one block',
    (tester) async {
      await tester.runAsync(() async {
        final api = FakeApi()
          ..threadsResult = [makeThread('a', runState: RunState.running)];
        final stream = FakeStream();
        final store = DashboardStore(api: api, stream: stream);
        await store.init();
        store.clickActor('a');

        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(body: LiveOutputTab(store: store)),
          ),
        );

        final text = List.filled(40000, 'x').join();
        stream.liveCtrl.add(LiveOutputChunk(actorId: 'a', text: text));
        await Future<void>.delayed(Duration.zero);
        await tester.pump(const Duration(milliseconds: 250));

        expect(store.live.value, hasLength(3));
        final renderedLiveBlocks = tester
            .widgetList<SelectableText>(find.byType(SelectableText))
            .map((widget) => widget.data)
            .whereType<String>()
            .where((value) => value.startsWith('x'));
        expect(renderedLiveBlocks, isNotEmpty);
        expect(
          renderedLiveBlocks.every(
            (value) => value.length <= LiveLine.maxRenderCodeUnits,
          ),
          isTrue,
        );
        await store.dispose();
      });
    },
  );

  testWidgets(
    'renders state-driven action buttons: Run Now and Cancel for queued actors, and Interrupt (stop) for running actors',
    (tester) async {
      await tester.runAsync(() async {
        final api = FakeApi()
          ..threadsResult = [
            makeThread('root', created: 't0', runState: RunState.idle),
            makeThread(
              'queued-actor',
              parent: 'root',
              created: 't1',
              runState: RunState.queued,
            ),
            makeThread(
              'running-actor',
              parent: 'root',
              created: 't2',
              runState: RunState.running,
            ),
          ];
        final store = DashboardStore(api: api, stream: FakeStream());
        await store.init();

        await tester.pumpWidget(_harness(store));
        await tester.pump(const Duration(milliseconds: 50));

        // Queued actor shows "Run now" and "Cancel queued run" buttons
        expect(find.byTooltip('Run now'), findsOneWidget);
        expect(find.byTooltip('Cancel queued run'), findsOneWidget);
        expect(find.byIcon(Icons.fast_forward_rounded), findsOneWidget);

        // Running actor shows "Interrupt" button (with stop icon)
        expect(find.byTooltip('Interrupt'), findsOneWidget);
        expect(find.byIcon(Icons.stop_rounded), findsNWidgets(2));

        // Tap Run Now button on queued actor
        await tester.tap(find.byTooltip('Run now'));
        await tester.pump(const Duration(milliseconds: 50));
        expect(api.runNowCalls, ['queued-actor']);

        // Tap Cancel queued run button on queued actor
        await tester.tap(find.byTooltip('Cancel queued run'));
        await tester.pump(const Duration(milliseconds: 50));
        expect(api.interruptCalls, ['queued-actor']);

        // Tap Interrupt button on running actor
        await tester.tap(find.byTooltip('Interrupt'));
        await tester.pump(const Duration(milliseconds: 50));
        expect(api.interruptCalls, ['queued-actor', 'running-actor']);

        await store.dispose();
      });
    },
  );

  testWidgets(
    'ActorTree and DetailPanel react to authoritative runtime state deltas',
    (tester) async {
      await tester.runAsync(() async {
        final api = FakeApi()
          ..runtimeCursor = const RuntimeCursor(
            streamId: 'stream-a',
            revision: 0,
          )
          ..threadsResult = [
            makeThread('root', created: 't0', runState: RunState.idle),
            makeThread(
              'a',
              parent: 'root',
              created: 't1',
              runState: RunState.idle,
            ),
          ];
        final stream = FakeStream();
        final store = DashboardStore(api: api, stream: stream);
        await store.init();

        // Select 'a'
        store.clickActor('a');

        await tester.pumpWidget(_harness(store));
        await tester.pump(const Duration(milliseconds: 50));

        // In detail panel: 'a' is idle -> shows 'Run now' in detail panel header
        expect(find.byTooltip('Run now'), findsOneWidget);
        expect(find.byTooltip('Interrupt'), findsNothing);

        // The authoritative stream transitions 'a' to running.
        stream.runtimeStatesCtrl.add(
          const ActorRuntimeStateDelta(
            streamId: 'stream-a',
            revision: 1,
            actorId: 'a',
            runState: RunState.running,
          ),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await tester.pump(const Duration(milliseconds: 50));

        // Detail panel and tree row reactively show 'Interrupt'
        expect(find.byTooltip('Interrupt'), findsNWidgets(2));
        expect(find.byTooltip('Run now'), findsNothing);

        // 'a' transitions to queued.
        // Queue admission immediately revalidates the pacing explanation, so
        // model the authoritative snapshot published by the server.
        api
          ..runtimeCursor = const RuntimeCursor(
            streamId: 'stream-a',
            revision: 2,
          )
          ..threadsResult = [
            makeThread('root', created: 't0', runState: RunState.idle),
            makeThread(
              'a',
              parent: 'root',
              created: 't1',
              runState: RunState.queued,
            ),
          ];
        stream.runtimeStatesCtrl.add(
          const ActorRuntimeStateDelta(
            streamId: 'stream-a',
            revision: 2,
            actorId: 'a',
            runState: RunState.queued,
          ),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await tester.pump(const Duration(milliseconds: 50));

        // Detail panel and tree row reactively show 'Run now' and 'Cancel queued run'
        expect(find.byTooltip('Run now'), findsNWidgets(2));
        expect(find.byTooltip('Cancel queued run'), findsNWidgets(2));
        expect(find.byTooltip('Interrupt'), findsNothing);

        // 'a' transitions to idle.
        api
          ..runtimeCursor = const RuntimeCursor(
            streamId: 'stream-a',
            revision: 3,
          )
          ..threadsResult = [
            makeThread('root', created: 't0', runState: RunState.idle),
            makeThread(
              'a',
              parent: 'root',
              created: 't1',
              runState: RunState.idle,
            ),
          ];
        stream.runtimeStatesCtrl.add(
          const ActorRuntimeStateDelta(
            streamId: 'stream-a',
            revision: 3,
            actorId: 'a',
            runState: RunState.idle,
          ),
        );
        await tester.pump(const Duration(milliseconds: 50));
        await tester.pump(const Duration(milliseconds: 50));

        // Detail panel reactively shows 'Run now' in header
        expect(find.byTooltip('Run now'), findsOneWidget);
        expect(find.byTooltip('Cancel queued run'), findsNothing);
        expect(find.byTooltip('Interrupt'), findsNothing);

        await store.dispose();
      });
    },
  );

  testWidgets(
    'renders message_sent and message_received with counterparty handles',
    (tester) async {
      await tester.runAsync(() async {
        final api = _EventsLogFakeApi();
        final store = DashboardStore(api: api, stream: FakeStream());
        await store.init();

        await tester.pumpWidget(_harness(store));
        await tester.pump(const Duration(milliseconds: 50));

        // Click actor 'a' to load its events
        await tester.tap(find.text('a-handle'));
        await tester.pump(const Duration(milliseconds: 50));

        // Switch to the Events Log tab
        await tester.tap(find.byIcon(Icons.terminal));
        for (int i = 0; i < 10; i++) {
          await tester.pump(const Duration(milliseconds: 100));
        }

        // Assert that counterparty b's handle is displayed correctly for both events
        expect(find.text('to b-handle'), findsOneWidget);
        expect(find.text('from b-handle'), findsOneWidget);
        expect(find.text('→ b-handle'), findsNWidgets(2));
        expect(find.text('to unknown'), findsNothing);

        // Message bodies wait behind a chevron that sits right after the
        // chip, ahead of the `to …` / `from …` label (#922). Rows with no
        // body (spawn, handle grant) get no chevron.
        final chevrons = find.byTooltip('Show message');
        expect(chevrons, findsNWidgets(2));
        expect(find.byTooltip('Show details'), findsNothing);
        expect(find.text('I will check it now.'), findsNothing);
        expect(
          find.text('Please check the dashboard event log.'),
          findsNothing,
        );
        final sentLine = find.ancestor(
          of: find.text('to b-handle'),
          matching: find.byType(Wrap),
        );
        Rect inSentLine(Finder f) =>
            tester.getRect(find.descendant(of: sentLine, matching: f));
        final chip = inSentLine(find.text('message_sent'));
        final chevron = inSentLine(find.byTooltip('Show message'));
        final label = tester.getRect(find.text('to b-handle'));
        expect(chevron.left, greaterThan(chip.right));
        // The label follows the chevron, on the same line or a wrapped one.
        expect(
          label.left > chevron.right || label.top >= chevron.bottom,
          isTrue,
        );
        expect((chevron.center.dy - chip.center.dy).abs(), lessThan(4));

        await tester.tap(chevrons.first);
        await tester.tap(chevrons.last);
        await tester.pump(const Duration(milliseconds: 50));
        expect(find.byTooltip('Hide message'), findsNWidgets(2));
        expect(
          find.text('Please check the dashboard event log.'),
          findsOneWidget,
        );
        expect(find.text('I will check it now.'), findsOneWidget);
        expect(find.text('a6bf1ca9-43eb-466d-a06d-3a08e4f09605'), findsNothing);
        expect(find.text('d1411b1f-ec2e-498a-b140-cafc2049ba22'), findsNothing);

        // Assert that the selection actor 'a' (the sender/recipient of these events) is NOT
        // incorrectly shown as the target or sender (direction check)
        expect(find.text('to a-handle'), findsNothing);
        expect(find.text('from a-handle'), findsNothing);

        await store.dispose();
      });
    },
  );

  testWidgets('renders the actual selected model on run-start rows', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [makeThread('a', created: 't0')]
        ..eventPages = [
          EventPage(
            events: [
              makeEvent(
                'launch',
                'run_start',
                actor: 'a',
                payload:
                    '{"provider": "codex", "model": "gpt-5.6-sol", "responsive": false}',
              ),
            ],
            nextCursor: null,
          ),
        ];
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();
      await tester.pumpWidget(_harness(store));
      await tester.tap(find.text('a-handle'));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.tap(find.byIcon(Icons.terminal));
      for (int i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }

      // The model sits behind the chevron that follows the run_start chip.
      expect(find.textContaining('gpt-5.6-sol'), findsNothing);
      expect(find.text('Run prompt'), findsNothing);
      final chip = tester.getRect(find.text('run_start').last);
      final chevron = tester.getRect(find.byTooltip('Show run details'));
      expect(chevron.left, greaterThan(chip.right));
      expect((chevron.center.dy - chip.center.dy).abs(), lessThan(4));
      await tester.tap(find.byTooltip('Show run details'));
      for (int i = 0; i < 5; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(find.text('Resolved Model: gpt-5.6-sol'), findsOneWidget);
      expect(find.text('Prompt:'), findsOneWidget);
      await store.dispose();
    });
  });

  testWidgets('the Info tab swaps the charter preview for the full charter', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread(
            'a',
            parent: 'root',
            created: 't1',
            charterPreview: 'Hold the line\u2026',
          ),
        ]
        ..charters['a'] = 'Hold the line, and here is the rest of it.';
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.tap(find.text('a-handle'));
      await tester.pump(const Duration(milliseconds: 50));

      await tester.ensureVisible(find.text('Info'));
      await tester.tap(find.text('Info'));
      for (int i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }

      // Asked once, for the actor that is actually open.
      expect(api.charterCalls, ['a']);
      expect(
        find.text('Hold the line, and here is the rest of it.'),
        findsOneWidget,
      );
      // The clipped version is gone rather than sitting above the full text.
      expect(find.text('Hold the line\u2026'), findsNothing);

      await store.dispose();
    });
  });

  testWidgets('Info caches a brief until actor selection changes', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread('a', parent: 'root', created: 't1'),
          makeThread('b', parent: 'root', created: 't2'),
        ]
        ..briefs['a'] =
            '## WHAT\n**Fixture purpose**\n## HOW\n- Fixture rules\n## DOMAIN\nFixture knowledge';
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();
      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.tap(find.text('a-handle'));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.ensureVisible(find.text('Info'));
      await tester.tap(find.text('Info'));
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(find.text('Brief'), findsOneWidget);
      expect(find.text('WHAT'), findsOneWidget);
      expect(find.text('Fixture purpose'), findsOneWidget);
      expect(find.text('Fixture rules'), findsOneWidget);
      expect(find.text(api.briefs['a']!), findsNothing);
      api.briefs['a'] = '## WHAT\nUpdated purpose';
      final calls = api.charterCalls.length;
      await store.refreshThreads();
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(find.text('Fixture purpose'), findsOneWidget);
      expect(find.text('Updated purpose'), findsNothing);
      expect(api.charterCalls, hasLength(calls));
      await tester.tap(find.text('b-handle'));
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(find.text('No brief yet.'), findsOneWidget);
      await tester.tap(find.text('a-handle'));
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(find.text('Updated purpose'), findsOneWidget);
      expect(find.text('Fixture purpose'), findsNothing);
      expect(api.charterCalls, hasLength(calls + 2));
      await tester.tap(find.text('b-handle'));
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(find.text('No brief yet.'), findsOneWidget);
      expect(find.text('Updated purpose'), findsNothing);
      await store.dispose();
    });
  });

  testWidgets(
    'Info opens the latest brief changes, then one change with its explanation (Option B)',
    (tester) async {
      await tester.runAsync(() async {
        const seed =
            '## WHAT\nSeed purpose [mesh:messages/m-0]\n\n## HOW\n\n## DOMAIN';
        const gen1 =
            '## WHAT\nSeed purpose [mesh:messages/m-0]\n\n## HOW\nThree colours [mesh:messages/m-1]\n\n## DOMAIN';
        const gen2 =
            '## WHAT\nSeed purpose [mesh:messages/m-0]\n\n## HOW\nTwo colours [mesh:messages/m-2]\n\n## DOMAIN';
        final api = FakeApi()
          ..threadsResult = [
            makeThread('root', created: 't0'),
            makeThread('a', parent: 'root', created: 't1'),
          ]
          ..briefs['a'] = gen2
          ..briefGenerations['a'] = 2
          ..briefUpdatedAts['a'] = '2026-10-10T13:30:00Z'
          ..briefRevisions['a'] = [
            const BriefRevision(
              generation: 2,
              updatedAt: '2026-10-10T13:30:00Z',
              actingPrincipal: 'a',
              before: gen1,
              after: gen2,
              explanation: 'The parent narrowed the palette.',
            ),
            const BriefRevision(
              generation: 1,
              updatedAt: '2026-10-10T13:00:00Z',
              actingPrincipal: 'a',
              before: seed,
              after: gen1,
            ),
          ];

        final store = DashboardStore(api: api, stream: FakeStream());
        await store.init();
        await tester.pumpWidget(_harness(store));
        await tester.pump(const Duration(milliseconds: 50));
        await tester.tap(find.text('a-handle'));
        await tester.pump(const Duration(milliseconds: 50));
        await tester.ensureVisible(find.text('Info'));
        await tester.tap(find.text('Info'));
        for (var i = 0; i < 10; i++) {
          await tester.pump(const Duration(milliseconds: 100));
        }

        expect(find.text('Brief'), findsOneWidget);
        expect(find.text('Gen 2'), findsOneWidget);
        expect(
          find.byKey(const ValueKey('brief-history-button')),
          findsOneWidget,
        );

        // The update time opens the history as well as the icon does.
        await tester.tap(find.byKey(const ValueKey('brief-history-time')));
        for (var i = 0; i < 5; i++) {
          await tester.pump(const Duration(milliseconds: 100));
        }
        expect(find.text('Brief history — a-handle'), findsOneWidget);
        expect(find.text('Latest 2 changes'), findsOneWidget);
        expect(find.text('Current'), findsOneWidget);
        expect(find.text('The parent narrowed the palette.'), findsOneWidget);
        expect(find.text('No explanation given.'), findsOneWidget);
        expect(find.text('+1 −1'), findsOneWidget);
        expect(find.text('+1 −0'), findsOneWidget);

        await tester.tap(find.byKey(const ValueKey('brief-revision-2')));
        for (var i = 0; i < 3; i++) {
          await tester.pump(const Duration(milliseconds: 100));
        }
        expect(
          find.byKey(const ValueKey('brief-revision-detail')),
          findsOneWidget,
        );
        expect(find.text('Generation 2 change'), findsOneWidget);
        expect(find.text('Explanation'), findsOneWidget);
        expect(find.text('The parent narrowed the palette.'), findsOneWidget);
        expect(
          find.text('− Three colours [mesh:messages/m-1]'),
          findsOneWidget,
        );
        expect(find.text('+ Two colours [mesh:messages/m-2]'), findsOneWidget);
        expect(find.text('  Seed purpose [mesh:messages/m-0]'), findsOneWidget);

        await tester.tap(find.byKey(const ValueKey('brief-history-back')));
        for (var i = 0; i < 3; i++) {
          await tester.pump(const Duration(milliseconds: 100));
        }
        await tester.tap(find.byKey(const ValueKey('brief-revision-1')));
        for (var i = 0; i < 3; i++) {
          await tester.pump(const Duration(milliseconds: 100));
        }
        expect(find.text('Generation 1 change'), findsOneWidget);
        expect(find.text('No explanation given.'), findsOneWidget);
        expect(
          find.text('+ Three colours [mesh:messages/m-1]'),
          findsOneWidget,
        );

        await store.dispose();
      });
    },
  );

  testWidgets('the brief history is fullscreen on a narrow screen', (
    tester,
  ) async {
    await tester.runAsync(() async {
      tester.view
        ..physicalSize = const Size(390, 844)
        ..devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread('a', parent: 'root', created: 't1'),
        ]
        ..briefs['a'] = '## WHAT\nB [mesh:messages/m-1]\n\n## HOW\n\n## DOMAIN'
        ..briefGenerations['a'] = 1
        ..briefUpdatedAts['a'] = '2026-10-10T13:00:00Z'
        ..briefRevisions['a'] = [
          const BriefRevision(
            generation: 1,
            updatedAt: '2026-10-10T13:00:00Z',
            actingPrincipal: 'a',
            before: '## WHAT\nA [mesh:messages/m-0]\n\n## HOW\n\n## DOMAIN',
            after: '## WHAT\nB [mesh:messages/m-1]\n\n## HOW\n\n## DOMAIN',
          ),
        ];
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();
      store.clickActor('a');
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: DetailPanel(store: store, narrow: true)),
        ),
      );
      await tester.pump(const Duration(milliseconds: 50));
      await tester.tap(find.text('Info'));
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      await tester.tap(find.byKey(const ValueKey('brief-history-button')));
      for (var i = 0; i < 5; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      final dialog = find.ancestor(
        of: find.text('Brief history — a-handle'),
        matching: find.byType(Dialog),
      );
      expect(tester.getSize(dialog), const Size(390, 844));
      await store.dispose();
    });
  });

  testWidgets('the Info tab keeps the preview when the charter fetch fails', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread(
            'a',
            parent: 'root',
            created: 't1',
            charterPreview: 'Hold the line\u2026',
          ),
        ]
        ..charterError = Exception('offline');
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.tap(find.text('a-handle'));
      await tester.pump(const Duration(milliseconds: 50));

      await tester.ensureVisible(find.text('Info'));
      await tester.tap(find.text('Info'));
      for (int i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }

      // A failed fetch degrades to less charter, never to "No charter."
      expect(find.text('Hold the line\u2026'), findsOneWidget);
      expect(find.text('No charter.'), findsNothing);

      await store.dispose();
    });
  });

  testWidgets('the Info tab retries a failed charter fetch on the next poll', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread(
            'a',
            parent: 'root',
            created: 't1',
            charterPreview: 'Hold the line\u2026',
          ),
        ]
        ..charterError = Exception('offline');
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.tap(find.text('a-handle'));
      await tester.pump(const Duration(milliseconds: 50));

      await tester.ensureVisible(find.text('Info'));
      await tester.tap(find.text('Info'));
      for (int i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(find.text('Hold the line\u2026'), findsOneWidget);

      // The server comes back. The panel is still open on the same actor, so
      // nothing about the selection changes — only the next poll.
      api
        ..charterError = null
        ..charters['a'] = 'Hold the line, and here is the rest of it.';
      await store.refreshThreads();
      for (int i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }

      expect(
        find.text('Hold the line, and here is the rest of it.'),
        findsOneWidget,
      );

      await store.dispose();
    });
  });

  testWidgets('the Info tab keeps the newest charter when answers race', (
    tester,
  ) async {
    await tester.runAsync(() async {
      // One per fetch, so the test decides which answer arrives first.
      final gates = [
        Completer<String>(),
        Completer<String>(),
        Completer<String>(),
      ];
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread(
            'a',
            parent: 'root',
            created: 't1',
            charterPreview: 'Hold the line\u2026',
          ),
          makeThread(
            'b',
            parent: 'root',
            created: 't2',
            charterPreview: 'Hold another line\u2026',
          ),
        ]
        ..charterGates.addAll(gates);
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));

      // Select a, then b, then a again: two fetches for a are open at once,
      // and the panel cannot tell them apart by which actor they name.
      for (final handle in ['a-handle', 'b-handle', 'a-handle']) {
        await tester.tap(find.text(handle));
        await tester.pump(const Duration(milliseconds: 50));
        await tester.ensureVisible(find.text('Info'));
        await tester.tap(find.text('Info'));
        for (int i = 0; i < 5; i++) {
          await tester.pump(const Duration(milliseconds: 100));
        }
      }
      expect(api.charterCalls, ['a', 'b', 'a']);

      // The second look at a answers first; the first one lands after it.
      gates[2].complete('a, as it is now.');
      for (int i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      gates[0].complete('a, as it was.');
      for (int i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }

      expect(find.text('a, as it is now.'), findsOneWidget);
      expect(find.text('a, as it was.'), findsNothing);

      await store.dispose();
    });
  });

  testWidgets('renders a single model with no divergence surface', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread('a', parent: 'root', created: 't1', model: 'gpt-5-codex'),
        ];
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.text('gpt-5-codex'), findsOneWidget);
      // The tree's compact divergence chip is gone, not merely unlit.
      expect(find.text('DIFF'), findsNothing);

      await tester.tap(find.text('a-handle'));
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.text('MODEL DIVERGED'), findsNothing);

      await tester.ensureVisible(find.text('Info'));
      await tester.tap(find.text('Info'));
      // Pump several frames to complete the swipe animation without pumpAndSettle
      for (int i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }

      // One model row, and no second value to compare it against.
      expect(
        find.textContaining('Model: ', findRichText: true),
        findsOneWidget,
      );
      expect(
        find.textContaining('Requested: ', findRichText: true),
        findsNothing,
      );
      expect(
        find.textContaining('gpt-5-codex', findRichText: true),
        findsWidgets,
      );

      await store.dispose();
    });
  });

  testWidgets(
    'renders pending desiredModel in tree and detail panel as applies after next run',
    (tester) async {
      await tester.runAsync(() async {
        final api = FakeApi()
          ..threadsResult = [
            makeThread('root', created: 't0'),
            makeThread(
              'a',
              parent: 'root',
              created: 't1',
              provider: 'claude',
              model: 'gemini-3.7-flash-high',
              effort: 'medium',
              desiredModel: 'claude-opus-4-8',
              desiredEffort: null,
              effortChangePending: true,
            ),
          ];
        final store = DashboardStore(api: api, stream: FakeStream());
        await store.init();

        await tester.pumpWidget(_harness(store));
        await tester.pump(const Duration(milliseconds: 50));

        // Tree shows pending model transition
        expect(
          find.text('gemini-3.7-flash-high → claude-opus-4-8'),
          findsOneWidget,
        );
        expect(find.text(', medium → default'), findsOneWidget);

        await tester.tap(find.text('a-handle'));
        await tester.pump(const Duration(milliseconds: 50));

        await tester.ensureVisible(find.text('Info'));
        await tester.tap(find.text('Info'));
        for (int i = 0; i < 10; i++) {
          await tester.pump(const Duration(milliseconds: 100));
        }

        // Detail panel shows "gemini-3.7-flash-high → claude-opus-4-8 (applies after next run)"
        expect(
          find.textContaining(
            'gemini-3.7-flash-high → claude-opus-4-8 (applies after next run)',
            findRichText: true,
          ),
          findsOneWidget,
        );
        expect(
          find.textContaining(
            'medium → default (applies after next run)',
            findRichText: true,
          ),
          findsOneWidget,
        );

        await store.dispose();
      });
    },
  );

  testWidgets('Show Retired toggle reveals recently retired actors', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final recent = DateTime.now()
          .toUtc()
          .subtract(const Duration(days: 1))
          .toIso8601String();
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread(
            'gone',
            parent: 'root',
            status: 'retired',
            created: 't1',
            lastActiveAt: recent,
          ),
        ];
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.text('gone-handle'), findsNothing); // hidden by default

      await tester.tap(find.byType(Switch));
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.text('gone-handle'), findsOneWidget);
      await store.dispose();
    });
  });

  testWidgets('Show Retired toggle still hides stale retired actors', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final stale = DateTime.now()
          .toUtc()
          .subtract(const Duration(days: 8))
          .toIso8601String();
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread(
            'old',
            parent: 'root',
            status: 'retired',
            created: 't1',
            lastActiveAt: stale,
          ),
        ];
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));

      // Even with Show Retired enabled, an actor whose most recent mesh event
      // (here, its retirement) is more than a week old stays hidden.
      await tester.tap(find.byType(Switch));
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.text('old-handle'), findsNothing);
      await store.dispose();
    });
  });

  testWidgets('collapse and expand chevrons toggle sub-actor visibility', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread('child', parent: 'root', created: 't1'),
        ];
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));

      // Both are visible initially
      expect(find.text('root-handle'), findsOneWidget);
      expect(find.text('child-handle'), findsOneWidget);

      // Find the chevron icon. Since only 'root' has children, there's exactly one chevron (Icons.arrow_drop_down).
      final chevronFinder = find.byIcon(Icons.arrow_drop_down);
      expect(chevronFinder, findsOneWidget);

      // Tap the chevron to collapse
      await tester.tap(chevronFinder);
      await tester.pump(const Duration(milliseconds: 50));

      // 'child' should be hidden now, and root's chevron should point right
      expect(find.text('root-handle'), findsOneWidget);
      expect(find.text('child-handle'), findsNothing);
      expect(find.byIcon(Icons.arrow_right), findsOneWidget);
      expect(find.byIcon(Icons.arrow_drop_down), findsNothing);

      // Tap the chevron again to expand
      await tester.tap(find.byIcon(Icons.arrow_right));
      await tester.pump(const Duration(milliseconds: 50));

      // Both should be visible again
      expect(find.text('root-handle'), findsOneWidget);
      expect(find.text('child-handle'), findsOneWidget);
      expect(find.byIcon(Icons.arrow_drop_down), findsOneWidget);
      expect(find.byIcon(Icons.arrow_right), findsNothing);

      await store.dispose();
    });
  });

  testWidgets('header shows Halted when halted in the brand cluster', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..halted = true
        ..threadsResult = [makeThread('root', created: 't0')];
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 1100,
              child: MeshHeader(
                store: store,
                selected: DashboardView.actors,
                onSelect: (_) {},
              ),
            ),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.text('Halted'), findsOneWidget);
      expect(find.text('SYSTEM HALTED'), findsNothing);
      expect(find.text('Active'), findsNothing);
      expect(find.text('V1.4.0'), findsNothing);
      expect(
        tester.getTopLeft(find.text('Halted')).dx,
        lessThan(tester.getTopLeft(find.text('Actors')).dx),
      );
      await store.dispose();
    });
  });

  testWidgets('header shows a scheduler warning badge when at is unavailable', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..schedulerWarning = ['`atq` cannot be queried']
        ..threadsResult = [makeThread('root', created: 't0')];
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 1100,
              child: MeshHeader(
                store: store,
                selected: DashboardView.actors,
                onSelect: (_) {},
              ),
            ),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.text('Scheduler'), findsOneWidget);
      await store.dispose();
    });
  });

  testWidgets('header shows the brand mark and no routine status when active', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
        ]; // halted defaults false
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 1100,
              child: MeshHeader(
                store: store,
                selected: DashboardView.actors,
                onSelect: (_) {},
              ),
            ),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 50));

      // Issue #412: the antler/tree mark is the upper-left brand and no
      // routine status indicator renders during normal operation.
      expect(find.byType(BrandMark), findsOneWidget);
      expect(find.text('Active'), findsNothing);
      expect(find.text('Halted'), findsNothing);
      expect(
        tester.getTopLeft(find.byType(BrandMark)).dx,
        lessThan(tester.getTopLeft(find.text('Actors')).dx),
      );
      await store.dispose();
    });
  });

  testWidgets(
    'header renders per-provider remaining rings without visible percentages',
    (tester) async {
      await tester.runAsync(() async {
        final api = FakeApi()
          ..threadsResult = [makeThread('root', created: 't0')]
          ..quotaResult = _quotaSnapshot();
        final store = DashboardStore(api: api, stream: FakeStream());
        await store.init();
        await store.refreshQuota();

        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: SizedBox(width: 1100, child: MeshHeader(store: store)),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 50));

        expect(find.text('Claude'), findsOneWidget);
        expect(find.text('Codex'), findsOneWidget);
        expect(find.text('Agy'), findsOneWidget);
        expect(find.text('90%'), findsNothing);
        expect(find.text('50%'), findsNothing);
        expect(find.text('n/a'), findsNothing);
        expect(find.text('0%'), findsNothing);

        // Each provider now renders two concentric rings — weekly (outer),
        // then session/5h (inner) — in that order . Claude's is followed by
        // the single-ring Fable indicator (#752), unknown with no Fable window.
        final rings = tester
            .widgetList<CircularProgressIndicator>(
              find.byType(CircularProgressIndicator),
            )
            .toList();
        expect(rings, hasLength(7));
        expect(
          rings[0].value,
          0.97,
        ); // claude weekly: 3% used => 97% remaining.
        expect(
          rings[1].value,
          0.68,
        ); // claude session: 32% used => 68% remaining.
        expect(rings[2].value, 0.0); // fable: no Fable window => unknown.
        expect(rings[3].value, 0.1); // codex weekly: 90% used => 10% remaining.
        expect(rings[4].value, 0.88); // codex 5h: 12% used => 88% remaining.
        expect(rings[5].value, 0.5); // agy weekly: 50% used => 50% remaining.
        expect(
          rings[6].value,
          0.92,
        ); // agy five_hour: 8% used => 92% remaining.

        // The tooltip reports both the weekly and the session percentage.
        final claudeTooltip = tester.widget<Tooltip>(
          find.byType(Tooltip).first,
        );
        final claudeMsg = _tooltipMessage(claudeTooltip);
        expect(claudeMsg, contains('Weekly: 97% remaining'));
        expect(claudeMsg, contains('Session: 68% remaining'));

        // Geometry check standing in for a pixel screenshot: this sandbox's
        // Flutter SDK cache is read-only, so a headless-Chrome/CDP capture of
        // the real web build isn't available here. Assert directly that the
        // inner (session) ring is fully nested inside, and shares a center
        // with, the outer (weekly) ring — i.e. they render as concentric
        // circles rather than clipping or overlapping (the ISSUE_NUM/ISSUE_NUM class of
        // ring-clipping bug this repo has hit before).
        final outerRect = tester.getRect(
          find.byType(CircularProgressIndicator).at(0),
        );
        final innerRect = tester.getRect(
          find.byType(CircularProgressIndicator).at(1),
        );
        expect(outerRect.width, greaterThan(innerRect.width));
        expect(outerRect.height, greaterThan(innerRect.height));
        expect(outerRect.center, innerRect.center);
        expect(outerRect.contains(innerRect.topLeft), isTrue);
        expect(outerRect.contains(innerRect.bottomRight), isTrue);

        await store.dispose();
      });
    },
  );

  testWidgets(
    'provider tooltip shows the ground-truth scrape stamp as "as of HH:mm" '
    'and formats relative age across minutes, hours, and days (issue #9)',
    (tester) async {
      await tester.runAsync(() async {
        final now = DateTime.now().toUtc();
        final recentIso = now
            .subtract(const Duration(seconds: 30))
            .toIso8601String();
        final minutesAgoIso = now
            .subtract(const Duration(minutes: 5))
            .toIso8601String();
        final hoursAgoIso = now
            .subtract(const Duration(hours: 2))
            .toIso8601String();
        final daysAgoIso = now
            .subtract(const Duration(days: 2))
            .toIso8601String();

        final snapshot = QuotaSnapshotDto(
          generatedAt: now.toIso8601String(),
          providers: [
            ProviderQuotaDto(
              provider: 'claude',
              status: 'available',
              usedPercent: 3,
              tier: null,
              message: null,
              windows: [
                QuotaWindowDto(
                  id: 'weekly',
                  label: 'Weekly',
                  usedPercent: 3,
                  status: 'available',
                  headline: true,
                  windowMs: 604800000,
                  scrapedAt: recentIso,
                ),
              ],
            ),
            ProviderQuotaDto(
              provider: 'codex',
              status: 'available',
              usedPercent: 10,
              tier: null,
              message: null,
              windows: [
                QuotaWindowDto(
                  id: 'weekly',
                  label: 'Weekly',
                  usedPercent: 10,
                  status: 'available',
                  headline: true,
                  windowMs: 604800000,
                  scrapedAt: minutesAgoIso,
                ),
              ],
            ),
            ProviderQuotaDto(
              provider: 'agy',
              status: 'available',
              usedPercent: 20,
              tier: null,
              message: null,
              windows: [
                QuotaWindowDto(
                  id: 'weekly',
                  label: 'Weekly',
                  usedPercent: 20,
                  status: 'available',
                  headline: true,
                  windowMs: 604800000,
                  scrapedAt: hoursAgoIso,
                ),
              ],
            ),
            ProviderQuotaDto(
              provider: 'kimi',
              status: 'available',
              usedPercent: 15,
              tier: null,
              message: null,
              windows: [
                QuotaWindowDto(
                  id: 'weekly',
                  label: 'Weekly',
                  usedPercent: 15,
                  status: 'available',
                  headline: true,
                  windowMs: 604800000,
                  scrapedAt: daysAgoIso,
                ),
              ],
            ),
          ],
        );
        final api = FakeApi()
          ..threadsResult = [makeThread('root', created: 't0')]
          ..quotaResult = snapshot;
        final store = DashboardStore(api: api, stream: FakeStream());
        await store.init();
        await store.refreshQuota();

        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: SizedBox(width: 1100, child: MeshHeader(store: store)),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 50));

        final tooltips = tester
            .widgetList<Tooltip>(find.byType(Tooltip))
            .toList();
        // 4 providers in order: Claude, then Fable (#752), Codex, Agy, Kimi
        expect(tooltips, hasLength(5));

        // Claude: < 2m ago -> just now
        final tip0 = _tooltipMessage(tooltips[0]);
        expect(tip0, contains('Last Read: just now'));
        expect(tip0, isNot(contains('ago')));

        // Fable: no Fable window, so no scrape stamp of its own.
        final tip1 = _tooltipMessage(tooltips[1]);
        expect(tip1, contains('Last Read: n/a'));

        // Codex: 5m ago -> "5 minutes ago"
        final tip2 = _tooltipMessage(tooltips[2]);
        expect(tip2, contains('5 minutes ago'));

        // Agy: 2h ago -> "2 hours ago"
        final tip3 = _tooltipMessage(tooltips[3]);
        expect(tip3, contains('2 hours ago'));

        // Kimi: 2d ago -> "2 days ago"
        final tip4 = _tooltipMessage(tooltips[4]);
        expect(tip4, contains('2 days ago'));

        await store.dispose();
      });
    },
  );

  testWidgets(
    'header renders empty inner ring and "window reset at" tooltip when window is past reset (issue #9)',
    (tester) async {
      await tester.runAsync(() async {
        final pastResetIso = DateTime.now()
            .toUtc()
            .subtract(const Duration(minutes: 32))
            .toIso8601String();
        final snapshot = QuotaSnapshotDto(
          generatedAt: '2026-07-09T00:00:00.000Z',
          providers: [
            ProviderQuotaDto(
              provider: 'codex',
              status: 'available',
              usedPercent: 47,
              tier: null,
              message: null,
              windows: [
                const QuotaWindowDto(
                  id: 'weekly',
                  label: 'Weekly',
                  usedPercent: 10,
                  status: 'available',
                  headline: true,
                  windowMs: 604800000,
                ),
                QuotaWindowDto(
                  id: 'five_hour',
                  label: '5h',
                  usedPercent: 47,
                  status: 'available',
                  headline: false,
                  resetAtIso: pastResetIso,
                  windowMs: 18000000,
                ),
              ],
            ),
          ],
        );
        final api = FakeApi()
          ..threadsResult = [makeThread('root', created: 't0')]
          ..quotaResult = snapshot;
        final store = DashboardStore(api: api, stream: FakeStream());
        await store.init();
        await store.refreshQuota();

        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: SizedBox(width: 1100, child: MeshHeader(store: store)),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 50));

        final rings = tester
            .widgetList<CircularProgressIndicator>(
              find.byType(CircularProgressIndicator),
            )
            .toList();
        expect(rings, hasLength(2));
        expect(rings[0].value, 0.9); // weekly: 10% used => 90% remaining
        expect(rings[1].value, 0.0); // 5h: past reset => 0.0 (empty ring)

        final codexTooltip = tester.widget<Tooltip>(find.byType(Tooltip).first);
        final codexMsg = _tooltipMessage(codexTooltip);
        expect(codexMsg, contains('Weekly: 90% remaining'));
        expect(codexMsg, contains('5h: window reset at '));
        expect(codexMsg, contains('no fresh read since'));
        expect(codexMsg, isNot(contains('5h: 53% remaining')));
        expect(codexMsg, isNot(contains('5h: 47% quota remaining')));

        await store.dispose();
      });
    },
  );

  testWidgets(
    'quota provider config selects each provider primary window independently',
    (tester) async {
      await tester.runAsync(() async {
        final api = FakeApi()
          ..threadsResult = [makeThread('root', created: 't0')]
          ..quotaResult = _quotaSnapshot();
        final store = DashboardStore(api: api, stream: FakeStream());
        await store.init();
        await store.refreshQuota();

        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: SizedBox(
                width: 1100,
                child: MeshHeader(
                  store: store,
                  quotaProviders: const {
                    'claude': QuotaProviderConfig(primaryWindow: 'session'),
                    'codex': QuotaProviderConfig(primaryWindow: 'weekly'),
                    'agy': QuotaProviderConfig(primaryWindow: 'weekly'),
                  },
                ),
              ),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 50));

        final rings = tester
            .widgetList<CircularProgressIndicator>(
              find.byType(CircularProgressIndicator),
            )
            .toList();
        // Claude's session-primary ring, then Fable's (#752), Codex, Agy.
        expect(rings, hasLength(4));
        expect(
          rings[0].value,
          0.68,
        ); // claude session, not the unknown weekly slot.
        expect(rings[1].value, 0.0); // fable: no Fable window => unknown.
        expect(rings[2].value, 0.1);
        expect(rings[3].value, 0.5);
        expect(find.text('68%'), findsNothing);

        await store.dispose();
      });
    },
  );

  testWidgets(
    'quota 503 leaves the header quiet and does not set a dashboard error',
    (tester) async {
      await tester.runAsync(() async {
        final api = FakeApi()
          ..threadsResult = [makeThread('root', created: 't0')]
          ..quotaError = DashboardApiException(
            Uri.parse('/api/quota'),
            503,
            'unavailable',
          );
        final store = DashboardStore(api: api, stream: FakeStream());
        await store.init();
        await store.refreshQuota();

        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(
              body: SizedBox(width: 1100, child: MeshHeader(store: store)),
            ),
          ),
        );
        await tester.pump(const Duration(milliseconds: 50));

        expect(find.text('CLAUDE'), findsNothing);
        expect(store.error.valueOrNull, isNull);

        await store.dispose();
      });
    },
  );

  testWidgets('renders actor avatars with size 52 and shows the actor title', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0', title: 'Custom Root Title'),
        ];
      final store = DashboardStore(api: api, stream: FakeStream());
      await store.init();

      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));

      // The handle is shown.
      expect(find.text('root-handle'), findsOneWidget);
      // The custom title is shown.
      expect(find.text('Custom Root Title'), findsOneWidget);

      // The ActorAvatar widget has size 52.
      final avatarFinder = find.byType(ActorAvatar);
      expect(avatarFinder, findsOneWidget);
      final avatar = tester.widget<ActorAvatar>(avatarFinder);
      expect(avatar.size, 52);

      await store.dispose();
    });
  });

  group('quotaScheduleColor (ISSUE_NUM schedule-aware pace coloring)', () {
    // Fixed reference instant so every case is deterministic regardless of
    // the wall clock the test suite happens to run at.
    final now = DateTime.utc(2026, 1, 1, 0, 0, 0);
    const fiveHourMs = 5 * 60 * 60 * 1000;

    QuotaWindowDto window({
      double? usedPercent,
      String status = 'available',
      String? resetAtIso,
      int windowMs = fiveHourMs,
    }) => QuotaWindowDto(
      id: 'session',
      label: 'Session',
      usedPercent: usedPercent,
      status: status,
      resetAtIso: resetAtIso,
      headline: false,
      windowMs: windowMs,
    );

    test('unknown/null window reads grey (muted), never crashes', () {
      expect(quotaScheduleColor(null, now: now), MeshColors.textMuted);
      expect(
        quotaScheduleColor(
          window(usedPercent: null, status: 'unknown'),
          now: now,
        ),
        MeshColors.textMuted,
      );
    });

    test('window past its reset (resetAtIso < now) reads grey (muted)', () {
      final w = window(
        usedPercent: 53,
        resetAtIso: now.subtract(const Duration(minutes: 32)).toIso8601String(),
      );
      expect(quotaScheduleColor(w, now: now), MeshColors.textMuted);
    });

    test('burning slow (delta >= 15) reads green', () {
      // 20% used (80% quota remaining) with 50% time remaining => delta 30,
      // meaningfully ahead of schedule.
      final w = window(
        usedPercent: 20,
        resetAtIso: now
            .add(const Duration(hours: 2, minutes: 30))
            .toIso8601String(),
      );
      expect(quotaScheduleColor(w, now: now), MeshColors.statusActive);
    });

    test('on pace (delta within the +/-15 band) reads amber', () {
      // Half the window elapsed (timeRemainingPct ~50%) but only 40% quota
      // left => delta ~ -10, inside the neutral "on pace" band.
      final w = window(
        usedPercent: 60,
        resetAtIso: now
            .add(const Duration(hours: 2, minutes: 30))
            .toIso8601String(),
      );
      expect(quotaScheduleColor(w, now: now), MeshColors.statusIdle);
    });

    test('burning fast (delta <= -15) reads red', () {
      // Window just started (timeRemainingPct clamps to 100%) but quota is
      // nearly exhausted => delta ~ -95, well past the "on pace" band.
      final w = window(
        usedPercent: 95,
        resetAtIso: now.add(const Duration(days: 30)).toIso8601String(),
      );
      expect(quotaScheduleColor(w, now: now), MeshColors.statusHalted);
    });

    test('delta exactly on the burning-fast boundary (-15) reads red', () {
      final w = window(
        usedPercent: 65,
        resetAtIso: now
            .add(const Duration(hours: 2, minutes: 30))
            .toIso8601String(),
      );
      expect(quotaScheduleColor(w, now: now), MeshColors.statusHalted);
    });

    test('delta exactly on the burning-slow boundary (+15) reads green', () {
      final w = window(
        usedPercent: 35,
        resetAtIso: now
            .add(const Duration(hours: 2, minutes: 30))
            .toIso8601String(),
      );
      expect(quotaScheduleColor(w, now: now), MeshColors.statusActive);
    });

    test(
      'falls back to quota-only thresholds when resetAtIso cannot be parsed',
      () {
        // Unparseable reset text DateTime.tryParse rejects, and
        // the ring falls back to coloring by remaining quota alone.
        const unparsed = 'Jul 13, 2:59am (UTC)';
        expect(
          quotaScheduleColor(
            window(usedPercent: 10, resetAtIso: unparsed),
            now: now,
          ),
          MeshColors.statusActive, // 90% remaining
        );
        expect(
          quotaScheduleColor(
            window(usedPercent: 50, resetAtIso: unparsed),
            now: now,
          ),
          MeshColors.statusIdle, // 50% remaining
        );
        expect(
          quotaScheduleColor(
            window(usedPercent: 85, resetAtIso: unparsed),
            now: now,
          ),
          MeshColors.statusHalted, // 15% remaining
        );
      },
    );

    test('falls back to quota-only thresholds when resetAtIso is absent', () {
      expect(
        quotaScheduleColor(window(usedPercent: 10, resetAtIso: null), now: now),
        MeshColors.statusActive,
      );
    });
  });

  group('kDefaultQuotaProviders', () {
    test(
      'kimi surfaces the five_hour session window (inner ring), ISSUE_NUM',
      () {
        final kimi = kDefaultQuotaProviders['kimi'];
        expect(kimi, isNotNull);
        expect(kimi!.primaryWindow, 'weekly');
        // Regression for the weekly-only opt-out: kimi's DTO now carries both
        // windows, so the inner ring must be wired to five_hour like codex/agy.
        expect(kimi.sessionWindow, 'five_hour');
        expect(
          kimi.sessionWindow,
          kDefaultQuotaProviders['agy']!.sessionWindow,
        );
      },
    );
  });

  testWidgets('ActorTree supports drag-to-reorder for sibling actors', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread('child-1', parent: 'root', created: 't1'),
          makeThread('child-2', parent: 'root', created: 't2'),
        ];
      final cache = FakeTreePreferencesCache();
      final store = DashboardStore(
        api: api,
        stream: FakeStream(),
        treePreferencesCache: cache,
      );
      await store.init();

      await tester.pumpWidget(_harness(store));
      await tester.pump(const Duration(milliseconds: 50));

      // Verify Draggables and DragTargets exist for actors
      expect(find.byType(Draggable<ThreadDto>), findsNWidgets(3));
      expect(find.byType(DragTarget<ThreadDto>), findsNWidgets(3));

      // Find Draggable for child-2
      final child2Finder = find.widgetWithText(
        Draggable<ThreadDto>,
        'child-2-handle',
      );
      expect(child2Finder, findsOneWidget);

      // Find DragTarget for child-1
      final child1Target = find.widgetWithText(
        DragTarget<ThreadDto>,
        'child-1-handle',
      );
      expect(child1Target, findsOneWidget);

      // Drag child-2 onto child-1 (upper half -> before child-1)
      final firstLocation = tester.getCenter(child2Finder);
      final targetTopLocation =
          tester.getTopLeft(child1Target) + const Offset(20, 5);

      final gesture = await tester.startGesture(firstLocation);
      await tester.pump(const Duration(milliseconds: 50));
      await gesture.moveTo(targetTopLocation);
      await tester.pump(const Duration(milliseconds: 50));
      await gesture.up();
      await tester.pump(const Duration(milliseconds: 50));

      // Verify child-2 is now before child-1
      expect(store.flattenedVisible().map((t) => t.id), [
        'root',
        'child-2',
        'child-1',
      ]);
      expect(cache.storedActorOrder?['root'], ['child-2', 'child-1']);

      await store.dispose();
    });
  });

  testWidgets(
    'ActorTree center drop persists actor reparenting and refreshes the tree',
    (tester) async {
      await tester.runAsync(() async {
        final api = FakeApi()
          ..threadsResult = [
            makeThread('root', created: 't0'),
            makeThread('parent-a', parent: 'root', created: 't1'),
            makeThread('parent-b', parent: 'root', created: 't2'),
            makeThread('worker', parent: 'parent-a', created: 't3'),
          ];
        final store = DashboardStore(
          api: api,
          stream: FakeStream(),
          treePreferencesCache: FakeTreePreferencesCache(),
        );
        await store.init();
        await tester.pumpWidget(_harness(store));
        await tester.pump(const Duration(milliseconds: 50));

        final worker = find.widgetWithText(
          Draggable<ThreadDto>,
          'worker-handle',
        );
        final newParent = find.widgetWithText(
          DragTarget<ThreadDto>,
          'parent-b-handle',
        );
        expect(worker, findsOneWidget);
        expect(newParent, findsOneWidget);

        final reparent = await tester.startGesture(tester.getCenter(worker));
        await tester.pump(const Duration(milliseconds: 50));
        await reparent.moveTo(tester.getCenter(newParent));
        await tester.pump(const Duration(milliseconds: 50));
        await reparent.up();
        await tester.pump(const Duration(milliseconds: 100));

        expect(api.actorReparentCalls, [(id: 'worker', parentId: 'parent-b')]);
        expect(store.actor('worker')?.parentId, 'parent-b');
        await store.dispose();
      });
    },
  );

  testWidgets('ActorTree uses LongPressDraggable when touchTargets is true', (
    tester,
  ) async {
    await tester.runAsync(() async {
      final api = FakeApi()
        ..threadsResult = [
          makeThread('root', created: 't0'),
          makeThread('child-1', parent: 'root', created: 't1'),
        ];
      final cache = FakeTreePreferencesCache();
      final store = DashboardStore(
        api: api,
        stream: FakeStream(),
        treePreferencesCache: cache,
      );
      await store.init();

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: ActorTree(store: store, touchTargets: true)),
        ),
      );
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.byType(LongPressDraggable<ThreadDto>), findsNWidgets(2));
      expect(find.byType(Draggable<ThreadDto>), findsNothing);

      await store.dispose();
    });
  });
}
