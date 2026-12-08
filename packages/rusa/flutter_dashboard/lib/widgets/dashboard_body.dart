import 'dart:async';
import 'package:flutter/material.dart'; // ignore: deprecated_member_use

import '../assistant_platform.dart';
import '../breakpoints.dart';
import '../dashboard_url.dart';
import '../dashboard_url_core.dart';
import '../models.dart';
import '../store.dart';
import '../theme.dart';
import 'actor_tree.dart';
import 'chat_room.dart';
import 'detail_panel.dart';
import 'first_actor_bootstrap.dart';
import 'header.dart';
import 'mobile_nav_drawer.dart';
import 'overview_tab.dart';
import 'resizable_sidebar.dart';
import 'work_tab.dart';

// The 411x485 cover-screen Room is the explicitly short layout. 520 leaves
// conservative room for the same physical cover panel at a 2.5 device-pixel
// ratio (432x509 logical px); normal phone and desktop heights keep the header.
const _shortRoomMaxHeight = 520.0;

/// The header + responsive master-detail body. Lives in its own (VM-safe) file
/// — importing no web-only code — so the screenshot harness can render the real
/// layout headlessly.
///
///  • Wide  (≥ [kNarrowBreakpoint]): actor tree on the left, detail on the right,
///    with the nav and quota inline in the header.
///  • Narrow (< [kNarrowBreakpoint]): a full-width list; tapping an actor
///    navigates to its full-width detail. The nav moves into a drawer opened
///    from the header's hamburger, and inside a detail a back arrow takes that
///    same slot rather than adding a row of its own.
class DashboardBody extends StatefulWidget {
  const DashboardBody({
    super.key,
    required this.store,
    this.understandingBuilder,
    this.reportsBuilder,
    this.onLogout,
    this.onNavigation,
    this.profilePhotoUrl,
    this.assistantRole,
  });

  final DashboardStore store;
  final VoidCallback? onLogout;
  final Future<void> Function()? onNavigation;
  final String? profilePhotoUrl;

  /// Android's assistant role, offered from the phone drawer; null elsewhere.
  final AssistantRole? assistantRole;

  /// Builds the Integrated Understanding view shown when its nav item is active.
  /// Injected by the web entrypoint (main.dart) so THIS file stays free of the
  /// web-only IU / glass-goals imports — keeping it VM-safe for the headless
  /// screenshot harness. Null in tests → the IU nav still renders, but selecting
  /// it shows a small placeholder.
  final WidgetBuilder? understandingBuilder;

  /// Builds the IU Reports view — since ISSUE_NUM a sub-view of the IU route
  /// (selected by the in-route switch), not its own nav destination.
  final WidgetBuilder? reportsBuilder;

  @override
  State<DashboardBody> createState() => _DashboardBodyState();
}

class _DashboardBodyState extends State<DashboardBody> {
  late DashboardView _view;
  bool _hasNavigated = false;
  StreamSubscription<String?>? _focusSub;
  StreamSubscription<String?>? _actorSub;
  final GlobalKey<ScaffoldState> _scaffoldKey = GlobalKey<ScaffoldState>();

  /// The view the address named when this body was mounted, read exactly once:
  /// the first [writeDashboardViewToUrl] (the seeded streams replay one as soon
  /// as they are subscribed) puts a view in the address, so re-reading it later
  /// would no longer tell us whether the *load* was addressed.
  DashboardView? _urlNamedView;

  /// Whether the landing view has been settled against the viewport, which
  /// takes the body's own layout constraints and so can only happen once it is
  /// being laid out.
  bool _landingViewResolved = false;

  @override
  void initState() {
    super.initState();
    _urlNamedView = dashboardViewFromUrl();
    _view = _urlNamedView ?? DashboardView.overview;
    final initialObligation = focusedObligationIdFromUrl();
    if (initialObligation != null) {
      widget.store.setFocusedObligationId(initialObligation);
    }
    final initialActor = focusedActorIdFromUrl();
    if (initialActor != null) {
      widget.store.clickActor(initialActor);
    }
    // Both seeded BehaviorSubjects replay after subscription, supplying the
    // initial URL write as well as later focus and actor updates.
    _focusSub = widget.store.focusedObligationId.listen((id) {
      if (mounted) {
        writeDashboardViewToUrl(
          _view,
          focusedObligationId: id,
          focusedActorId: widget.store.primary.valueOrNull,
          onNavigation: widget.onNavigation,
          replace: true,
        );
      }
    });

    _actorSub = widget.store.primary.listen((id) {
      if (mounted) {
        writeDashboardViewToUrl(
          _view,
          focusedObligationId: widget.store.focusedObligationId.valueOrNull,
          focusedActorId: id,
          onNavigation: widget.onNavigation,
          replace: true,
        );
      }
    });
  }

  /// Settles where the load lands, once the body knows how much room it has.
  /// Taken only for the first bounded layout, so a later rotation never yanks
  /// you off the view you are reading. Assigns [_view] directly rather than
  /// through `setState`: this runs during layout, and every read of `_view` in
  /// this same pass happens below it.
  void _resolveLandingView(BoxConstraints constraints) {
    if (_landingViewResolved || !constraints.hasBoundedHeight) return;
    _landingViewResolved = true;
    _view = landingViewFor(
      urlNamedView: _urlNamedView,
      height: constraints.maxHeight,
    );
  }

  /// Browser back/forward and other platform pushes, from the enclosing
  /// [Router]. Null when the body is mounted without one (the screenshot
  /// harness and widget tests), where there is no browser history to follow.
  /// Its `value` is the last platform push, not the current address (in-app
  /// writes never update it), so it is read only inside the listener.
  RouteInformationProvider? _routeProvider;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final provider = Router.maybeOf(context)?.routeInformationProvider;
    if (provider != _routeProvider) {
      _routeProvider?.removeListener(_onRouteChanged);
      _routeProvider = provider;
      _routeProvider?.addListener(_onRouteChanged);
    }
  }

  void _onRouteChanged() {
    final routeInfo = _routeProvider?.value;
    if (routeInfo != null) {
      // Multi-entry browser back arrives here as a route push, not popRoute,
      // so the Navigator never sees it. Close any dialogs and the drawer, then
      // show the address the browser moved to, so view and URL stay in step
      // without rewriting the entry the browser just reached.
      final page = ModalRoute.of(context);
      if (page != null && !page.isCurrent) {
        Navigator.of(context).popUntil((route) => route == page);
      }
      _scaffoldKey.currentState?.closeDrawer();
      _applyRouteInformation(routeInfo);
    }
  }

  @override
  void dispose() {
    _routeProvider?.removeListener(_onRouteChanged);
    _focusSub?.cancel();
    _actorSub?.cancel();
    super.dispose();
  }

  void _selectView(DashboardView view) {
    if (_view == view) return;
    _hasNavigated = true;
    setState(() => _view = view);
    writeDashboardViewToUrl(
      view,
      focusedObligationId: widget.store.focusedObligationId.valueOrNull,
      focusedActorId: widget.store.primary.valueOrNull,
      onNavigation: widget.onNavigation,
      replace: false,
    );
  }

  void _applyRouteInformation(RouteInformation routeInformation) {
    final uri = routeInformation.uri;
    // A bare `/` is never in this session's history: the replayed focus write
    // replaces it with the settled landing view's path before any push.
    final targetView = parseDashboardView(uri) ?? DashboardView.overview;
    final obligationId = parseFocusedObligationId(uri);
    final actorId = parseFocusedActorId(uri);

    if (obligationId != widget.store.focusedObligationId.valueOrNull) {
      if (obligationId != null || targetView == DashboardView.work) {
        widget.store.setFocusedObligationId(obligationId);
      }
    }
    if (actorId != widget.store.primary.valueOrNull) {
      if (actorId != null) {
        widget.store.clickActor(actorId);
      } else if (targetView == DashboardView.actors) {
        widget.store.clearSelection();
      }
    }

    if (_view != targetView) {
      _hasNavigated = true;
      setState(() => _view = targetView);
      if (widget.onNavigation != null) {
        unawaited(widget.onNavigation!());
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        _resolveLandingView(constraints);
        final headerlessRoom =
            _view == DashboardView.chatRoom &&
            constraints.maxWidth < kNarrowBreakpoint &&
            constraints.maxHeight <= _shortRoomMaxHeight;
        return StreamBuilder<bool>(
          stream: widget.store.walkieActive,
          initialData: widget.store.walkieActive.valueOrNull ?? false,
          builder: (context, walkieSnap) {
            final walkieActive = walkieSnap.data ?? false;
            final hideHeader = headerlessRoom ||
                (walkieActive && constraints.maxHeight < kShortViewportHeight);

            // Desktop / wide layout (constraints.maxWidth >= kNarrowBreakpoint):
            // Navigation lives in the header, so no drawer Scaffold is needed.
            // On desktop/web viewPadding is 0.0 (SafeArea is a no-op), while on
            // Android landscape / tablets SafeArea(bottom: true) protects against
            // navigation bars and top is protected if the header is hidden.
            if (constraints.maxWidth >= kNarrowBreakpoint) {
              return SafeArea(
                top: hideHeader,
                bottom: true,
                child: _chrome(hideRoomHeader: hideHeader),
              );
            }

            // On a phone the header's leading slot carries the navigation: the
            // hamburger that opens the drawer, or — once an actor's detail is open
            // — the back arrow out of it.
            return StreamBuilder<String?>(
              stream: widget.store.primary,
              initialData: widget.store.primary.valueOrNull,
              builder: (context, snap) {
                final inActorDetail =
                    _view == DashboardView.actors && snap.data != null;
                // A nested Scaffold of our own: the drawer has to hang off a
                // Scaffold, and this body is rendered directly — without main.dart's
                // — by the screenshot harness and the widget tests, so owning one
                // keeps the drawer (and this file) VM-safe. An exceptionally short
                // narrow Room uses this scaffold: without its header, the left-edge
                // drawer gesture is its navigation entry point.
                // #1221: on Android the body starts behind system overlays.
                // When the header is present, MeshHeader insets its own contents
                // by the top view padding while keeping its color behind the
                // status bar (top: false). A headerless short room or short walkie
                // insets the top directly (top: true). The bottom edge is
                // insets-protected against the Android 3-button navigation bar (bottom: true).
                return Scaffold(
                  key: _scaffoldKey,
                  backgroundColor: MeshColors.bgPrimary,
                  drawer: MobileNavDrawer(
                    store: widget.store,
                    selected: _view,
                    onSelect: _selectView,
                    quotaProviders: _quotaProviders(
                      widget.store.dashboardConfig.valueOrNull,
                    ),
                    onLogout: widget.onLogout,
                    profilePhotoUrl: widget.profilePhotoUrl,
                    profileDisplayName: widget.store.operatorDisplayName,
                    assistantRole: widget.assistantRole,
                  ),
                  body: SafeArea(
                    top: hideHeader,
                    bottom: true,
                    child: _chrome(
                      onMenuTap: () => _scaffoldKey.currentState?.openDrawer(),
                      onBack: inActorDetail ? widget.store.clearSelection : null,
                      detailActorId: inActorDetail ? snap.data : null,
                      hideRoomHeader: hideHeader,
                    ),
                  ),
                );
              },
            );
          },
        );
      },
    );
  }

  /// The header + current view. Paints the dark base color directly (not just
  /// via the Scaffold) so the detail pane — which draws no background of its
  /// own — stays on-theme everywhere, including the headless screenshot capture.
  Widget _chrome({
    VoidCallback? onMenuTap,
    VoidCallback? onBack,
    String? detailActorId,
    bool hideRoomHeader = false,
  }) {
    Widget header(ThreadDto? detail) {
      return MeshHeader(
        onLogout: widget.onLogout,
        profilePhotoUrl: widget.profilePhotoUrl,
        profileDisplayName: widget.store.operatorDisplayName,
        store: widget.store,
        selected: _view,
        onSelect: _selectView,
        quotaProviders: _quotaProviders(
          widget.store.dashboardConfig.valueOrNull,
        ),
        onMenuTap: onMenuTap,
        onBack: onBack,
        pageTitle: _pageTitleFor(_view),
        detailActor: detail,
      );
    }

    // Phone identity must track live run state: the overflow menu's actions
    // are derived from the actor's dot state, so the header rebuilds off the
    // actorStates stream — a one-time snapshot here would leave the actions
    // stale until some unrelated rebuild. Desktop passes no id and keeps the
    // header it has always built.
    final phoneHeader = detailActorId == null
        ? header(null)
        : StreamBuilder<ActorStateSnapshot>(
            stream: widget.store.actorStates,
            initialData: widget.store.actorStates.value,
            builder: (context, snap) =>
                header(snap.data?.actors[detailActorId]?.thread),
          );

    final bodyContent = _view == DashboardView.overview
        ? OverviewTab(
            store: widget.store,
            onSelectView: _selectView,
            trackNavigation: _hasNavigated,
          )
        : (_view == DashboardView.understanding ||
              _view == DashboardView.reports)
        ? _IuBody(
            view: _view,
            onSelect: _selectView,
            understandingBuilder: widget.understandingBuilder,
            reportsBuilder: widget.reportsBuilder,
          )
        : _view == DashboardView.work
        ? WorkTab(store: widget.store, onSelectView: _selectView)
        : _view == DashboardView.chatRoom
        ? ChatRoomTab(store: widget.store)
        : _ActorsBody(store: widget.store, onSelectView: _selectView);

    return ColoredBox(
      color: MeshColors.bgPrimary,
      child: Column(
        children: [
          if (!hideRoomHeader) phoneHeader,
          Expanded(
            child: Builder(
              builder: (context) => MediaQuery.removePadding(
                context: context,
                removeTop: !hideRoomHeader,
                child: FirstActorBootstrap(
                  store: widget.store,
                  child: bodyContent,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// The phone app bar's page identity (issue #462): the active destination's
/// label, so the phone header names the page instead of the product. Ignored
/// by the desktop header shape, which keeps the brand row.
String _pageTitleFor(DashboardView view) {
  for (final destination in kDashboardDestinations) {
    if (destination.isActive(view)) return destination.label;
  }
  throw StateError('No dashboard destination configured for view: $view');
}

/// Where a load lands: the view the address named, if it named one, and
/// otherwise the default that suits [height]. On a truly short viewport — the
/// geometry the walkie-talkie takes over full screen — the overview's stacked
/// cards have nowhere to go, so the actor hierarchy is the useful landing.
///
/// Short means short at any width: the header already collapses its walkie row
/// on the same [kShortViewportHeight] threshold regardless of width, and a wide
/// 450px-tall window has no more room for stacked overview cards than a
/// landscape phone does.
DashboardView landingViewFor({
  required DashboardView? urlNamedView,
  required double height,
}) {
  if (urlNamedView != null) return urlNamedView;
  return height < kShortViewportHeight
      ? DashboardView.actors
      : DashboardView.overview;
}

Map<String, QuotaProviderConfig> _quotaProviders(DashboardConfigDto? config) {
  // The server config only overrides `primaryWindow` today, so carry the
  // default `sessionWindow` (the concentric inner ring, ISSUE_NUM) forward rather
  // than losing it whenever a provider has a server-side override.
  final fromConfig =
      config?.quotaProviders.map(
        (provider, entry) => MapEntry(
          provider,
          QuotaProviderConfig(
            primaryWindow: entry.primaryWindow,
            sessionWindow: kDefaultQuotaProviders[provider]?.sessionWindow,
          ),
        ),
      ) ??
      const <String, QuotaProviderConfig>{};
  return {...kDefaultQuotaProviders, ...fromConfig};
}

/// The IU experience : ONE route carrying both sub-views, with the
/// node/report choice switched here rather than from a second top-level nav
/// destination.
///
/// Each sub-view keeps its own path (`/understanding`, `/reports`), so existing
/// links stay valid and the address bar still names what you are looking at —
/// the switch just moved from the header into the route.
class _IuBody extends StatelessWidget {
  const _IuBody({
    required this.view,
    required this.onSelect,
    this.understandingBuilder,
    this.reportsBuilder,
  });

  final DashboardView view;
  final ValueChanged<DashboardView> onSelect;
  final WidgetBuilder? understandingBuilder;
  final WidgetBuilder? reportsBuilder;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _IuViewSwitch(selected: view, onSelect: onSelect),
        const Divider(height: 1, color: MeshColors.border),
        Expanded(
          child: view == DashboardView.reports
              ? (reportsBuilder?.call(context) ??
                    const _UnavailableView('IU Reports'))
              : (understandingBuilder?.call(context) ??
                    const _UnavailableView('Integrated Understanding')),
        ),
      ],
    );
  }
}

/// The in-route Nodes/Reports switch. Sits directly under the header so the
/// selected IU sub-view is always visible, not buried in the view it selects.
class _IuViewSwitch extends StatelessWidget {
  const _IuViewSwitch({required this.selected, required this.onSelect});

  final DashboardView selected;
  final ValueChanged<DashboardView> onSelect;

  @override
  Widget build(BuildContext context) {
    return Container(
      color: MeshColors.bgSecondary,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      child: Row(
        children: [
          _IuViewSegment(
            label: 'Nodes',
            view: DashboardView.understanding,
            selected: selected,
            onSelect: onSelect,
          ),
          const SizedBox(width: 6),
          _IuViewSegment(
            label: 'Reports',
            view: DashboardView.reports,
            selected: selected,
            onSelect: onSelect,
          ),
        ],
      ),
    );
  }
}

class _IuViewSegment extends StatelessWidget {
  const _IuViewSegment({
    required this.label,
    required this.view,
    required this.selected,
    required this.onSelect,
  });

  final String label;
  final DashboardView view;
  final DashboardView selected;
  final ValueChanged<DashboardView> onSelect;

  @override
  Widget build(BuildContext context) {
    final active = view == selected;
    return TextButton(
      onPressed: () => onSelect(view),
      style: TextButton.styleFrom(
        foregroundColor: active ? MeshColors.accent : MeshColors.textSecondary,
        backgroundColor: active ? MeshColors.bgPrimary : Colors.transparent,
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
        minimumSize: Size.zero,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(6),
          side: BorderSide(
            color: active ? MeshColors.accent : MeshColors.border,
          ),
        ),
        textStyle: TextStyle(
          fontSize: 13,
          fontWeight: active ? FontWeight.w700 : FontWeight.w500,
        ),
      ),
      child: Text(label),
    );
  }
}

/// The Actors view: the responsive master-detail that used to be DashboardBody's
/// whole body. Unchanged behaviour — just lifted into its own widget so the
/// header nav can switch it out for the IU view.
class _ActorsBody extends StatelessWidget {
  const _ActorsBody({required this.store, required this.onSelectView});

  final DashboardStore store;
  final ValueChanged<DashboardView> onSelectView;

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        if (constraints.maxWidth < kNarrowBreakpoint) {
          return _NarrowBody(store: store, onSelectView: onSelectView);
        }
        return ResizableSidebar(
          defaultWidth: 360,
          initialWidth: store.sidebarWidth('actors'),
          onWidthChanged: (width) => store.setSidebarWidth('actors', width),
          sidebar: ActorTree(
            store: store,
            width: double.infinity,
            showBorder: false,
          ),
          detail: DetailPanel(store: store, onSelectView: onSelectView),
        );
      },
    );
  }
}

/// Shown when a nav item is selected but no builder was injected (tests /
/// non-web hosts). Production always injects it from main.dart.
class _UnavailableView extends StatelessWidget {
  const _UnavailableView(this.name);
  final String name;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Text(
        '$name view unavailable in this build.',
        style: const TextStyle(color: MeshColors.textSecondary),
      ),
    );
  }
}

/// Mobile master-detail navigation: shows the full-width actor list until an
/// actor is selected, then gives that actor's detail the whole screen. The way
/// back is the header's back arrow (wired by [DashboardBody] from the same
/// `primary` stream), so the detail spends none of its own height on one.
class _NarrowBody extends StatelessWidget {
  const _NarrowBody({required this.store, required this.onSelectView});

  final DashboardStore store;
  final ValueChanged<DashboardView> onSelectView;

  @override
  Widget build(BuildContext context) {
    return StreamBuilder<String?>(
      stream: store.primary,
      initialData: store.primary.valueOrNull,
      builder: (_, snap) {
        if (snap.data == null) {
          // No actor chosen → the list is the whole screen.
          return ActorTree(
            store: store,
            width: double.infinity,
            touchTargets: true,
          );
        }
        return DetailPanel(
          store: store,
          narrow: true,
          onSelectView: onSelectView,
        );
      },
    );
  }
}
