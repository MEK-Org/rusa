import 'package:flutter/material.dart'; // ignore: deprecated_member_use
import 'package:flutter_test/flutter_test.dart';
import 'package:rusa_dashboard/models.dart';
import 'package:rusa_dashboard/store.dart';
import 'package:rusa_dashboard/util.dart';
import 'package:rusa_dashboard/widgets/inbox_item_row.dart';
import 'package:rusa_dashboard/widgets/inbox_tab.dart';
import 'package:rusa_dashboard/widgets/obligation_card.dart';
import 'package:rusa_dashboard/widgets/obligation_status.dart';
import 'package:rusa_dashboard/widgets/reference_preview.dart';

import 'fakes.dart';

Widget _host(Widget child) => MaterialApp(
  home: Scaffold(body: SingleChildScrollView(child: child)),
);

Map<String, dynamic> _readyHeadPayload(String obligationId) => {
  'type': 'obligation.ready_head',
  'obligationId': obligationId,
  'intent': 'Carried intent for $obligationId',
};

void main() {
  group('ObligationRow', () {
    testWidgets('leads its title with an OBLIGATION chip and follows it '
        'with status', (tester) async {
      final store = DashboardStore(api: FakeApi(), stream: FakeStream());
      await tester.pumpWidget(
        _host(
          ObligationRow(
            obligation: makeObligation(
              'ob-1',
              title: 'Ship the fix',
              intent: 'Ship the fix\nThen verify it in staging.',
            ),
            store: store,
            showActions: false,
            trailing: const Text('trailing-action'),
          ),
        ),
      );

      final chip = tester.getRect(find.byType(ReferenceKindChip));
      final title = tester.getRect(find.text('Ship the fix'));
      final status = tester.getRect(find.byType(ObligationStatusChip));
      // Chip, title, then status, all on one row.
      expect(chip.right, lessThanOrEqualTo(title.left));
      expect(chip.top, lessThan(title.bottom));
      expect(chip.bottom, greaterThan(title.top));
      expect(status.left, greaterThan(title.right));
      // The intent sits below that row, starting under the chip.
      final intent = tester.getRect(
        find.textContaining('verify it in staging'),
      );
      expect(intent.top, greaterThanOrEqualTo(chip.bottom));
      expect(intent.left, chip.left);
      expect(
        tester.getRect(find.text('trailing-action')).left,
        greaterThan(chip.right),
      );
    });

    testWidgets('can leave the chip off where the list already says so', (
      tester,
    ) async {
      final store = DashboardStore(api: FakeApi(), stream: FakeStream());
      await tester.pumpWidget(
        _host(
          ObligationRow(
            obligation: makeObligation('ob-1', title: 'Ship the fix'),
            store: store,
            showKindChip: false,
          ),
        ),
      );

      expect(find.text('OBLIGATION'), findsNothing);
      expect(find.text('Ship the fix'), findsOneWidget);
    });

    testWidgets(
      'renders external link icon button next to status and removes bottom reference URL (#898)',
      (tester) async {
        final store = DashboardStore(api: FakeApi(), stream: FakeStream());
        final opened = <String>[];
        var selectedView = false;

        await tester.pumpWidget(
          _host(
            ObligationRow(
              obligation: makeObligation(
                'ob-898',
                title: 'Link button on card',
                intent: 'Open external reference from button',
                externalRef: 'github:MEK-Org/rusa/issues/898',
              ),
              store: store,
              openLink: opened.add,
              onSelectView: (_) => selectedView = true,
            ),
          ),
        );

        // Icon button exists next to status chip
        final iconFinder = find.byIcon(Icons.open_in_new);
        expect(iconFinder, findsOneWidget);
        expect(find.byTooltip('Open in new tab'), findsOneWidget);

        final statusRect = tester.getRect(find.byType(ObligationStatusChip));
        final iconRect = tester.getRect(iconFinder);
        expect(iconRect.left, greaterThanOrEqualTo(statusRect.right));

        // Bottom reference URL text is removed
        expect(find.text('Reference: '), findsNothing);
        expect(find.text('github:MEK-Org/rusa/issues/898'), findsNothing);

        // Tapping icon button opens link without navigating the dashboard card
        await tester.tap(iconFinder);
        await tester.pump();
        expect(opened, ['https://github.com/MEK-Org/rusa/issues/898']);
        expect(selectedView, isFalse);
        expect(store.focusedObligationId.value, isNull);

        // Tapping card body focuses obligation
        await tester.tap(find.text('Link button on card'));
        await tester.pump();
        expect(selectedView, isTrue);
        expect(store.focusedObligationId.value, 'ob-898');
      },
    );

    testWidgets('omits external link icon button when externalRef is absent', (
      tester,
    ) async {
      final store = DashboardStore(api: FakeApi(), stream: FakeStream());
      await tester.pumpWidget(
        _host(
          ObligationRow(
            obligation: makeObligation('ob-no-ref', title: 'No external ref'),
            store: store,
          ),
        ),
      );

      expect(find.byIcon(Icons.open_in_new), findsNothing);
      expect(find.text('Reference: '), findsNothing);
    });
  });

  group('referenceUrl', () {
    test('converts GitHub references to canonical web URLs', () {
      expect(
        referenceUrl('github:MEK-Org/rusa/issues/898'),
        'https://github.com/MEK-Org/rusa/issues/898',
      );
      expect(
        referenceUrl('github:MEK-Org/rusa/pulls/871'),
        'https://github.com/MEK-Org/rusa/pull/871',
      );
      expect(
        referenceUrl('github:MEK-Org/rusa/issues/898/comments/12345'),
        'https://github.com/MEK-Org/rusa/issues/898#issuecomment-12345',
      );
      expect(
        referenceUrl('github:MEK-Org/rusa/pulls/871/comments/67890'),
        'https://github.com/MEK-Org/rusa/pull/871#discussion_r67890',
      );
      expect(
        referenceUrl('github:MEK-Org/rusa/pulls/871/reviews/5401'),
        'https://github.com/MEK-Org/rusa/pull/871#pullrequestreview-5401',
      );
      expect(
        referenceUrl('github:MEK-Org/rusa/branches/feature'),
        'https://github.com/MEK-Org/rusa/tree/feature',
      );
      expect(
        referenceUrl('github:MEK-Org/rusa/branches/mc%2F0940705a%2Ffix'),
        'https://github.com/MEK-Org/rusa/tree/mc%2F0940705a%2Ffix',
      );
      expect(
        referenceUrl('github:MEK-Org/rusa'),
        'https://github.com/MEK-Org/rusa',
      );
      expect(referenceUrl('github:MEK-Org'), 'https://github.com/MEK-Org');
    });

    test('converts Slack references to web URLs', () {
      expect(
        referenceUrl('slack:channels/C123'),
        'https://app.slack.com/archives/C123',
      );
      expect(
        referenceUrl('slack:channels/C123/messages/1720000000.000001'),
        'https://app.slack.com/archives/C123/p1720000000000001',
      );
    });

    test('passes through raw http/https URLs', () {
      expect(
        referenceUrl('https://github.com/MEK-Org/rusa/issues/898'),
        'https://github.com/MEK-Org/rusa/issues/898',
      );
    });

    test('returns null for unsupported schemes or empty strings', () {
      expect(referenceUrl(null), isNull);
      expect(referenceUrl(''), isNull);
      expect(referenceUrl('   '), isNull);
      expect(referenceUrl('mesh:messages/uuid'), isNull);
    });
  });

  group('referenceKindLabel', () {
    test('names what the reference is, else its source', () {
      expect(referenceKindLabel('mesh', 'mesh_message'), 'MESH MESSAGE');
      expect(referenceKindLabel('github', 'github_pull_request'), 'GITHUB PR');
      expect(referenceKindLabel('github', 'github_issue'), 'GITHUB ISSUE');
      expect(referenceKindLabel('slack', 'slack_message'), 'SLACK MESSAGE');
      expect(referenceKindLabel('github', null), 'GITHUB');
    });
  });

  group('ready-head inbox entries', () {
    test('share one obligation lookup across rebuilds', () async {
      final api = FakeApi();
      final store = DashboardStore(api: api, stream: FakeStream());

      final first = await store.obligationById('ob-1');
      final second = await store.obligationById('ob-1');

      expect(first?.id, 'ob-1');
      expect(second?.id, 'ob-1');
      expect(api.obligationDetailCallCount, 1);
    });

    testWidgets('render in the inbox tab as the obligation, with dismiss', (
      tester,
    ) async {
      final api = FakeApi()
        ..obligationsResult = [
          makeObligation('ob-1', ownerId: 'actor-a', title: 'Ship the fix'),
        ]
        ..inboxResultsByStatus['unhandled'] = {
          'entries': [
            {
              'id': 'entry-1',
              'source': 'obligation:ob-1',
              'deliveredAt': '2026-08-30T12:00:00.000Z',
              'payload': _readyHeadPayload('ob-1'),
            },
          ],
        }
        ..inboxResultsByStatus['handled'] = {'entries': []};
      final store = DashboardStore(
        api: api,
        stream: FakeStream(),
        quotaCache: FakeQuotaCache(),
        treePreferencesCache: FakeTreePreferencesCache(),
      );
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: InboxTab(actorId: 'actor-a', store: store),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('OBLIGATION.READY_HEAD'), findsNothing);
      expect(find.text('obligation:ob-1'), findsNothing);
      // One card for the inbox entry; the Ready Obligations list shows the
      // same obligation without a chip.
      expect(find.text('OBLIGATION'), findsOneWidget);
      expect(find.text('Ship the fix'), findsNWidgets(2));

      await tester.tap(find.text('Dismiss'));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(ElevatedButton, 'Dismiss'));
      await tester.pumpAndSettle();
      expect(api.markInboxHandledCalls.single.entryId, 'entry-1');
    });

    testWidgets('render on an overview row as the obligation card', (
      tester,
    ) async {
      final api = FakeApi()
        ..obligationsResult = [makeObligation('ob-1', title: 'Ship the fix')];
      final store = DashboardStore(api: api, stream: FakeStream());
      final entry = InboxEntryDto(
        id: 'entry-1',
        actorId: 'actor-1',
        source: 'obligation:ob-1',
        deliveredAt: '2026-08-30T12:00:00.000Z',
        payload: {..._readyHeadPayload('ob-1'), 'priority': 'responsive'},
      );
      expect(InboxItemRow.rendersOwnFrame(entry), isTrue);

      await tester.pumpWidget(
        _host(InboxItemRow(entry: entry, moreCount: 3, store: store)),
      );
      await tester.pumpAndSettle();

      expect(find.text('OBLIGATION'), findsOneWidget);
      expect(find.text('Ship the fix'), findsOneWidget);
      expect(find.text('RESPONSIVE'), findsOneWidget);
      expect(find.text('(+3 more)'), findsOneWidget);
      expect(find.byType(InboxChip), findsNothing);
    });

    testWidgets('fall back to the carried intent when the obligation cannot '
        'load', (tester) async {
      final api = FakeApi()
        ..obligationDetailByOffset = (id, _) => throw StateError('not found');
      final store = DashboardStore(api: api, stream: FakeStream());
      final entry = InboxEntryDto(
        id: 'entry-1',
        actorId: 'actor-1',
        source: 'obligation:ob-gone',
        deliveredAt: '2026-08-30T12:00:00.000Z',
        payload: _readyHeadPayload('ob-gone'),
      );

      await tester.pumpWidget(_host(InboxItemRow(entry: entry, store: store)));
      await tester.pumpAndSettle();

      expect(find.text('OBLIGATION'), findsOneWidget);
      expect(find.text('Carried intent for ob-gone'), findsOneWidget);
    });
  });

  group('#610 entries tied to an obligation', () {
    const pr = ReferenceDto(
      ref: 'github:rusa-e2e/scratch/pulls/3',
      scheme: 'github',
      title: 'rusa-e2e/scratch#3 — Tighten inbox payload validation',
      url: 'https://github.com/rusa-e2e/scratch/pull/3',
      entity: {
        'type': 'github_pull_request',
        'title': 'Tighten inbox payload validation',
      },
    );

    InboxEntryDto reviewEntry({String? obligationId}) =>
        InboxEntryDto.fromJson({
          'id': 'entry-review',
          'actorId': 'actor-1',
          'source': 'github:rusa-e2e/scratch/pulls/3',
          'deliveredAt': '2026-10-01T12:00:00.000Z',
          'payload': {
            'type': 'pull_request_review.submitted',
            'reviewId': 1,
            'priority': 'responsive',
          },
          'reference': {
            'ref': pr.ref,
            'scheme': pr.scheme,
            'title': pr.title,
            'url': pr.url,
            'entity': pr.entity,
          },
          'obligationId': ?obligationId,
        });

    testWidgets('a GitHub event shows the obligation that owns its source', (
      tester,
    ) async {
      final api = FakeApi()
        ..obligationsResult = [
          makeObligation('ob-pr', title: 'Land the validation PR'),
        ];
      final store = DashboardStore(api: api, stream: FakeStream());
      final entry = reviewEntry(obligationId: 'ob-pr');
      expect(entry.obligationId, 'ob-pr');
      expect(InboxItemRow.rendersOwnFrame(entry), isTrue);

      await tester.pumpWidget(
        _host(InboxItemRow(entry: entry, moreCount: 2, store: store)),
      );
      await tester.pumpAndSettle();

      expect(find.text('OBLIGATION'), findsOneWidget);
      expect(find.text('Land the validation PR'), findsOneWidget);
      expect(find.text('GITHUB PR'), findsNothing);
      expect(find.text('RESPONSIVE'), findsOneWidget);
      expect(find.text('(+2 more)'), findsOneWidget);
    });

    testWidgets('an untied GitHub event keeps its own card', (tester) async {
      final store = DashboardStore(api: FakeApi(), stream: FakeStream());
      final entry = reviewEntry();
      expect(entry.obligationId, isNull);

      await tester.pumpWidget(_host(InboxItemRow(entry: entry, store: store)));
      await tester.pumpAndSettle();

      expect(find.text('OBLIGATION'), findsNothing);
      expect(find.byType(ReferencePreview), findsOneWidget);
    });

    testWidgets('a responsive ready signal shows its obligation', (
      tester,
    ) async {
      final api = FakeApi()
        ..obligationsResult = [makeObligation('ob-1', title: 'Ship the fix')];
      final store = DashboardStore(api: api, stream: FakeStream());
      final entry = InboxEntryDto.fromJson({
        'id': 'entry-1',
        'actorId': 'actor-1',
        'source': 'obligation:ob-1',
        'deliveredAt': '2026-10-01T12:00:00.000Z',
        'payload': {
          'type': 'obligation.ready_responsive',
          'obligationId': 'ob-1',
          'intent': 'Carried intent for ob-1',
          'priority': 'responsive',
        },
        'obligationId': 'ob-1',
      });

      await tester.pumpWidget(_host(InboxItemRow(entry: entry, store: store)));
      await tester.pumpAndSettle();

      expect(find.text('OBLIGATION'), findsOneWidget);
      expect(find.text('Ship the fix'), findsOneWidget);
      expect(find.byType(InboxChip), findsNothing);
    });
  });
}
