import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart'; // ignore: deprecated_member_use
import 'package:flutter/services.dart';

import '../models.dart';
import '../store.dart';
import '../theme.dart';
import 'obligation_status.dart';
import 'owner_selector.dart';

Future<void> showCreateObligationDialog(
  BuildContext context,
  DashboardStore store, {
  String? defaultParentId,
  String? defaultOwnerId,
  VoidCallback? onCreated,
}) async {
  final formKey = GlobalKey<FormState>();
  final titleCtrl = TextEditingController();
  final intentCtrl = TextEditingController();
  final ownerIdCtrl = TextEditingController(text: defaultOwnerId ?? '');
  final parentIdCtrl = TextEditingController(text: defaultParentId ?? '');
  final externalRefCtrl = TextEditingController();
  final priorityCtrl = TextEditingController();
  bool isSubmitting = false;

  await showDialog<void>(
    context: context,
    builder: (dialogContext) => StatefulBuilder(
      builder: (context, setState) {
        return AlertDialog(
          backgroundColor: MeshColors.bgSecondary,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(10),
            side: const BorderSide(color: MeshColors.border),
          ),
          title: Text(
            defaultParentId == null ? 'Create Root Obligation' : 'Create Child Obligation',
            style: const TextStyle(color: MeshColors.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
          ),
          content: SingleChildScrollView(
            child: SizedBox(
              width: 440,
              child: Form(
                key: formKey,
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    if (defaultParentId != null) ...[
                      Container(
                        padding: const EdgeInsets.all(10),
                        margin: const EdgeInsets.only(bottom: 12),
                        decoration: BoxDecoration(
                          color: MeshColors.bgTertiary,
                          borderRadius: BorderRadius.circular(6),
                          border: Border.all(color: MeshColors.border),
                        ),
                        child: Row(
                          children: [
                            const Text('Parent ID: ', style: TextStyle(color: MeshColors.textSecondary, fontSize: 12)),
                            Expanded(
                              child: Text(
                                defaultParentId,
                                style: const TextStyle(
                                  color: MeshColors.accent,
                                  fontFamily: kMonoFontFamily,
                                  fontSize: 12,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                    const Text('Title *', style: TextStyle(color: MeshColors.textSecondary, fontSize: 12)),
                    const SizedBox(height: 4),
                    TextFormField(
                      controller: titleCtrl,
                      maxLength: kObligationTitleMax,
                      style: const TextStyle(color: MeshColors.textPrimary, fontSize: 13),
                      decoration: const InputDecoration(
                        hintText: 'e.g. Game Type',
                        hintStyle: TextStyle(color: MeshColors.textMuted, fontSize: 12),
                        filled: true,
                        fillColor: MeshColors.bgPrimary,
                        border: OutlineInputBorder(borderSide: BorderSide(color: MeshColors.border)),
                        contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                        counterStyle: TextStyle(color: MeshColors.textMuted, fontSize: 10),
                      ),
                      validator: (val) => (val == null || val.trim().isEmpty) ? 'Title is required' : null,
                    ),
                    const SizedBox(height: 12),
                    const Text('Intent / Description', style: TextStyle(color: MeshColors.textSecondary, fontSize: 12)),
                    const SizedBox(height: 4),
                    TextFormField(
                      controller: intentCtrl,
                      maxLines: 4,
                      minLines: 2,
                      style: const TextStyle(color: MeshColors.textPrimary, fontSize: 13),
                      decoration: const InputDecoration(
                        hintText: 'What should become true, in words that still read months from now.',
                        hintStyle: TextStyle(color: MeshColors.textMuted, fontSize: 12),
                        filled: true,
                        fillColor: MeshColors.bgPrimary,
                        border: OutlineInputBorder(borderSide: BorderSide(color: MeshColors.border)),
                        contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      ),
                    ),
                    const SizedBox(height: 12),
                    const SizedBox(height: 12),
                    const Text('Owner ID or Handle *', style: TextStyle(color: MeshColors.textSecondary, fontSize: 12)),
                    const SizedBox(height: 4),
                    OwnerSelector(
                      store: store,
                      ownerIdCtrl: ownerIdCtrl,
                      decoration: const InputDecoration(
                        hintText: 'e.g. root, cloudy-porpoise',
                        hintStyle: TextStyle(color: MeshColors.textMuted, fontSize: 12),
                        filled: true,
                        fillColor: MeshColors.bgPrimary,
                        border: OutlineInputBorder(borderSide: BorderSide(color: MeshColors.border)),
                        contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      ),
                    ),
                    if (defaultParentId == null) ...[
                      const SizedBox(height: 12),
                      const Text('Parent ID (optional)', style: TextStyle(color: MeshColors.textSecondary, fontSize: 12)),
                      const SizedBox(height: 4),
                      TextFormField(
                        controller: parentIdCtrl,
                        style: const TextStyle(color: MeshColors.textPrimary, fontSize: 13, fontFamily: kMonoFontFamily),
                        decoration: const InputDecoration(
                          hintText: 'Leave blank for root obligation',
                          hintStyle: TextStyle(color: MeshColors.textMuted, fontSize: 12),
                          filled: true,
                          fillColor: MeshColors.bgPrimary,
                          border: OutlineInputBorder(borderSide: BorderSide(color: MeshColors.border)),
                          contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                        ),
                      ),
                    ],
                    const SizedBox(height: 12),
                    const Text('External Reference (optional)', style: TextStyle(color: MeshColors.textSecondary, fontSize: 12)),
                    const SizedBox(height: 4),
                    TextFormField(
                      controller: externalRefCtrl,
                      style: const TextStyle(color: MeshColors.textPrimary, fontSize: 13, fontFamily: kMonoFontFamily),
                      decoration: const InputDecoration(
                        hintText: 'e.g. github:MEK-Org/rusa/issues/33, or github:MEK-Org/rusa',
                        hintStyle: TextStyle(color: MeshColors.textMuted, fontSize: 12),
                        filled: true,
                        fillColor: MeshColors.bgPrimary,
                        border: OutlineInputBorder(borderSide: BorderSide(color: MeshColors.border)),
                        contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      ),
                    ),
                    const SizedBox(height: 12),
                    const Text('Explicit Priority Override (optional)', style: TextStyle(color: MeshColors.textSecondary, fontSize: 12)),
                    const SizedBox(height: 4),
                    TextFormField(
                      controller: priorityCtrl,
                      keyboardType: const TextInputType.numberWithOptions(decimal: true),
                      style: const TextStyle(color: MeshColors.textPrimary, fontSize: 13, fontFamily: kMonoFontFamily),
                      decoration: const InputDecoration(
                        hintText: 'e.g. 100.0 (defaults to parent or timestamp)',
                        hintStyle: TextStyle(color: MeshColors.textMuted, fontSize: 12),
                        filled: true,
                        fillColor: MeshColors.bgPrimary,
                        border: OutlineInputBorder(borderSide: BorderSide(color: MeshColors.border)),
                        contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
          actions: [
            TextButton(
              onPressed: isSubmitting ? null : () => Navigator.of(dialogContext).pop(),
              child: const Text('Cancel', style: TextStyle(color: MeshColors.textSecondary)),
            ),
            ElevatedButton(
              onPressed: isSubmitting
                  ? null
                  : () async {
                      if (!formKey.currentState!.validate()) return;
                      setState(() => isSubmitting = true);
                      try {
                        final rawParent = defaultParentId ?? parentIdCtrl.text.trim();
                        final parentId = rawParent.isEmpty ? null : rawParent;
                        final rawExt = externalRefCtrl.text.trim();
                        final externalRef = rawExt.isEmpty ? null : rawExt;
                        final rawPrio = priorityCtrl.text.trim();
                        final priority = rawPrio.isEmpty ? null : double.tryParse(rawPrio);

                        final typedText = ownerIdCtrl.text.trim();
                        final matches = store.actorStates.value.actors.values
                            .where((a) => a.handle == typedText || a.id == typedText)
                            .map((a) => a.id);
                        final resolvedId = matches.isNotEmpty ? matches.first : typedText;

                        final bodyText = intentCtrl.text.trim();
                        await store.mutateObligations(
                          () => store.api.createObligation(
                            ownerId: resolvedId,
                            title: titleCtrl.text.trim(),
                            parentId: parentId,
                            intent: bodyText.isEmpty ? null : bodyText,
                            externalRef: externalRef,
                            priority: priority,
                          ),
                        );

                        if (context.mounted) {
                          Navigator.of(dialogContext).pop();
                          ScaffoldMessenger.of(context).showSnackBar(
                            const SnackBar(content: Text('Obligation created successfully')),
                          );
                          onCreated?.call();
                        }
                      } catch (err) {
                        setState(() => isSubmitting = false);
                        if (context.mounted) {
                          ScaffoldMessenger.of(context).showSnackBar(
                            SnackBar(content: Text('Failed to create obligation: $err'), backgroundColor: MeshColors.statusHalted),
                          );
                        }
                      }
                    },
              style: ElevatedButton.styleFrom(
                backgroundColor: MeshColors.accent,
                foregroundColor: MeshColors.bgPrimary,
              ),
              child: isSubmitting
                  ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                  : const Text('Create'),
            ),
          ],
        );
      },
    ),
  );
}

Future<void> showReparentObligationDialog(
  BuildContext context,
  DashboardStore store,
  ObligationDto obligation, {
  VoidCallback? onReparented,
}) async {
  final formKey = GlobalKey<FormState>();
  final parentIdCtrl = TextEditingController(text: obligation.parentId ?? '');
  bool makeRoot = obligation.parentId == null;
  bool isSubmitting = false;

  await showDialog<void>(
    context: context,
    builder: (dialogContext) => StatefulBuilder(
      builder: (context, setState) {
        return AlertDialog(
          backgroundColor: MeshColors.bgSecondary,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(10),
            side: const BorderSide(color: MeshColors.border),
          ),
          title: const Text(
            'Reparent Obligation',
            style: TextStyle(color: MeshColors.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
          ),
          content: SizedBox(
            width: 420,
            child: Form(
              key: formKey,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'Target: ${obligation.heading}',
                    style: const TextStyle(color: MeshColors.textPrimary, fontWeight: FontWeight.w600, fontSize: 13),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'Current Parent: ${obligation.parentId ?? 'None (Root)'}',
                    style: const TextStyle(color: MeshColors.textMuted, fontSize: 12, fontFamily: kMonoFontFamily),
                  ),
                  const SizedBox(height: 16),
                  Row(
                    children: [
                      Expanded(
                        child: OutlinedButton(
                          onPressed: () => setState(() => makeRoot = true),
                          style: OutlinedButton.styleFrom(
                            backgroundColor: makeRoot ? MeshColors.bgSelected : MeshColors.bgPrimary,
                            foregroundColor: makeRoot ? MeshColors.accent : MeshColors.textSecondary,
                            side: BorderSide(
                              color: makeRoot ? MeshColors.accent : MeshColors.border,
                            ),
                          ),
                          child: const Text('Make Root', style: TextStyle(fontSize: 12)),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: OutlinedButton(
                          onPressed: () => setState(() => makeRoot = false),
                          style: OutlinedButton.styleFrom(
                            backgroundColor: !makeRoot ? MeshColors.bgSelected : MeshColors.bgPrimary,
                            foregroundColor: !makeRoot ? MeshColors.accent : MeshColors.textSecondary,
                            side: BorderSide(
                              color: !makeRoot ? MeshColors.accent : MeshColors.border,
                            ),
                          ),
                          child: const Text('Attach to Parent', style: TextStyle(fontSize: 12)),
                        ),
                      ),
                    ],
                  ),
                  if (!makeRoot) ...[
                    const SizedBox(height: 8),
                    TextFormField(
                      controller: parentIdCtrl,
                      style: const TextStyle(color: MeshColors.textPrimary, fontSize: 13, fontFamily: kMonoFontFamily),
                      decoration: const InputDecoration(
                        labelText: 'New Parent ID *',
                        labelStyle: TextStyle(color: MeshColors.textSecondary, fontSize: 12),
                        hintText: 'Enter parent obligation ID',
                        hintStyle: TextStyle(color: MeshColors.textMuted, fontSize: 12),
                        filled: true,
                        fillColor: MeshColors.bgPrimary,
                        border: OutlineInputBorder(borderSide: BorderSide(color: MeshColors.border)),
                        contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      ),
                      validator: (val) {
                        if (!makeRoot && (val == null || val.trim().isEmpty)) {
                          return 'Parent ID is required';
                        }
                        if (val?.trim() == obligation.id) {
                          return 'Cannot set obligation as its own parent';
                        }
                        return null;
                      },
                    ),
                  ],
                ],
              ),
            ),
          ),
          actions: [
            TextButton(
              onPressed: isSubmitting ? null : () => Navigator.of(dialogContext).pop(),
              child: const Text('Cancel', style: TextStyle(color: MeshColors.textSecondary)),
            ),
            ElevatedButton(
              onPressed: isSubmitting
                  ? null
                  : () async {
                      if (!formKey.currentState!.validate()) return;
                      setState(() => isSubmitting = true);
                      try {
                        final targetParentId = makeRoot ? null : parentIdCtrl.text.trim();
                        await store.mutateObligations(
                          () => store.api.reparentObligation(
                            obligation.id,
                            parentId: targetParentId,
                          ),
                        );

                        if (context.mounted) {
                          Navigator.of(dialogContext).pop();
                          ScaffoldMessenger.of(context).showSnackBar(
                            const SnackBar(content: Text('Obligation reparented successfully')),
                          );
                          onReparented?.call();
                        }
                      } catch (err) {
                        setState(() => isSubmitting = false);
                        if (context.mounted) {
                          ScaffoldMessenger.of(context).showSnackBar(
                            SnackBar(content: Text('Failed to reparent: $err'), backgroundColor: MeshColors.statusHalted),
                          );
                        }
                      }
                    },
              style: ElevatedButton.styleFrom(
                backgroundColor: MeshColors.accent,
                foregroundColor: MeshColors.bgPrimary,
              ),
              child: isSubmitting
                  ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                  : const Text('Reparent'),
            ),
          ],
        );
      },
    ),
  );
}

/// The server's bound on a reassignment message (OBLIGATION_REASSIGN_MESSAGE_MAX).
const _reassignMessageMax = 500;

Future<void> showReassignObligationDialog(
  BuildContext context,
  DashboardStore store,
  ObligationDto obligation, {
  VoidCallback? onReassigned,
}) async {
  final formKey = GlobalKey<FormState>();
  final ownerIdCtrl = TextEditingController(text: '');
  final messageCtrl = TextEditingController(text: '');
  var isSubmitting = false;

  await showDialog<void>(
    context: context,
    builder: (dialogContext) => StatefulBuilder(
      builder: (context, setState) => AlertDialog(
        backgroundColor: MeshColors.bgSecondary,
        title: const Text(
          'Reassign Obligation',
          style: TextStyle(color: MeshColors.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
        ),
        content: SizedBox(
          width: 420,
          child: Form(
            key: formKey,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  'Current owner: ${store.ownerLabel(obligation.ownerId)}',
                  style: const TextStyle(color: MeshColors.textMuted, fontFamily: kMonoFontFamily),
                ),
                const SizedBox(height: 16),
                OwnerSelector(
                  store: store,
                  ownerIdCtrl: ownerIdCtrl,
                  decoration: const InputDecoration(
                    labelText: 'Owner ID or Handle *',
                    hintText: 'Select a person, or enter an actor handle or UUID',
                    filled: true,
                    fillColor: MeshColors.bgPrimary,
                    border: OutlineInputBorder(borderSide: BorderSide(color: MeshColors.border)),
                    contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                  ),
                ),
                const SizedBox(height: 12),
                // Recorded in the obligation's history with the owner change
                // (#941). Counted as the server counts it: UTF-16 code units
                // after trimming, which is what Dart's String.length is. The
                // field's maxLength would count characters instead.
                TextFormField(
                  controller: messageCtrl,
                  minLines: 2,
                  maxLines: 4,
                  onChanged: (_) => setState(() {}),
                  validator: (value) => (value ?? '').trim().length > _reassignMessageMax
                      ? 'Message must be at most $_reassignMessageMax characters'
                      : null,
                  style: const TextStyle(color: MeshColors.textPrimary, fontSize: 13),
                  decoration: InputDecoration(
                    labelText: 'Message (optional)',
                    hintText: 'Why is this coming to them?',
                    counterText: '${messageCtrl.text.trim().length}/$_reassignMessageMax',
                    filled: true,
                    fillColor: MeshColors.bgPrimary,
                    border: const OutlineInputBorder(borderSide: BorderSide(color: MeshColors.border)),
                    contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                  ),
                ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: isSubmitting ? null : () => Navigator.of(dialogContext).pop(),
            child: const Text('Cancel'),
          ),
          ElevatedButton(
            onPressed: isSubmitting
                ? null
                : () async {
                    if (!formKey.currentState!.validate()) return;
                    setState(() => isSubmitting = true);
                    try {
                      final typedText = ownerIdCtrl.text.trim();
                      final matches = store.actorStates.value.actors.values
                          .where((a) => a.handle == typedText || a.id == typedText)
                          .map((a) => a.id);
                      final resolvedId = matches.isNotEmpty ? matches.first : typedText;

                      await store.mutateObligations(
                        () => store.api.reassignObligation(
                          obligation.id,
                          ownerId: resolvedId,
                          message: messageCtrl.text.trim(),
                        ),
                      );
                      if (context.mounted) {
                        Navigator.of(dialogContext).pop();
                        ScaffoldMessenger.of(context).showSnackBar(
                          const SnackBar(content: Text('Obligation reassigned successfully')),
                        );
                        onReassigned?.call();
                      }
                    } catch (err) {
                      setState(() => isSubmitting = false);
                      if (context.mounted) {
                        ScaffoldMessenger.of(context).showSnackBar(
                          SnackBar(content: Text('Failed to reassign: $err')),
                        );
                      }
                    }
                  },
            child: isSubmitting
                ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                : const Text('Reassign'),
          ),
        ],
      ),
    ),
  );
}

/// Link, relink or unlink the issue/PR/repo an obligation *is*.
///
/// Takes the reference syntax raw and lets the server validate it: the grammar
/// is the server's to define, and mirroring its rules in the client would give
/// two places to disagree about what a valid ref looks like.
Future<void> showEditExternalRefDialog(
  BuildContext context,
  DashboardStore store,
  ObligationDto obligation, {
  VoidCallback? onUpdated,
}) async {
  final controller = TextEditingController(text: obligation.externalRef ?? '');
  var submitting = false;
  String? error;

  await showDialog<void>(
    context: context,
    builder: (dialogContext) => StatefulBuilder(
      builder: (context, setState) => AlertDialog(
        backgroundColor: MeshColors.bgSecondary,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(10),
          side: const BorderSide(color: MeshColors.border),
        ),
        title: const Text(
          'External Reference',
          style: TextStyle(color: MeshColors.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
        ),
        content: SingleChildScrollView(
          child: SizedBox(
            width: 440,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'The object this obligation IS. Leave blank to unlink.',
                  style: TextStyle(color: MeshColors.textSecondary, fontSize: 12.5),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: controller,
                  autofocus: true,
                  style: const TextStyle(
                    color: MeshColors.textPrimary,
                    fontSize: 13,
                    fontFamily: kMonoFontFamily,
                  ),
                  decoration: const InputDecoration(
                    hintText: 'github:MEK-Org/rusa/issues/33',
                    hintStyle: TextStyle(color: MeshColors.textMuted, fontSize: 12),
                    filled: true,
                    fillColor: MeshColors.bgPrimary,
                    border: OutlineInputBorder(borderSide: BorderSide(color: MeshColors.border)),
                    contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                  ),
                ),
                const SizedBox(height: 8),
                const Text(
                  'An owner, repository, issue or pull request:\n'
                  'github:MEK-Org  ·  github:MEK-Org/rusa  ·  github:MEK-Org/rusa/pulls/76',
                  style: TextStyle(
                    color: MeshColors.textMuted,
                    fontSize: 11,
                    fontFamily: kMonoFontFamily,
                    height: 1.5,
                  ),
                ),
                if (error != null) ...[
                  const SizedBox(height: 10),
                  Text(
                    error!,
                    style: const TextStyle(color: MeshColors.statusHalted, fontSize: 12),
                  ),
                ],
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: submitting ? null : () => Navigator.of(dialogContext).pop(),
            child: const Text('Cancel', style: TextStyle(color: MeshColors.textSecondary)),
          ),
          ElevatedButton(
            style: ElevatedButton.styleFrom(
              backgroundColor: MeshColors.accent,
              foregroundColor: MeshColors.bgPrimary,
            ),
            onPressed: submitting
                ? null
                : () async {
                    setState(() {
                      submitting = true;
                      error = null;
                    });
                    try {
                      await store.mutateObligations(
                        () => store.api.setObligationExternalRef(
                          obligation.id,
                          controller.text,
                        ),
                      );
                      if (dialogContext.mounted) {
                        Navigator.of(dialogContext).pop();
                      }
                      onUpdated?.call();
                    } catch (e) {
                      // The server owns the grammar, so its complaint is the
                      // one worth showing — verbatim, in the dialog, rather
                      // than as a snackbar the operator has to chase.
                      setState(() {
                        submitting = false;
                        error = '$e';
                      });
                    }
                  },
            child: Text(submitting ? 'Saving...' : 'Save'),
          ),
        ],
      ),
    ),
  );
}

Future<void> confirmAndSetObligationStatus(
  BuildContext context,
  DashboardStore store,
  ObligationDto obligation,
  String status, {
  VoidCallback? onUpdated,
}) async {
  // The dialog resolves to the typed note on confirm and null on dismiss.
  final note = await showDialog<String>(
    context: context,
    builder: (_) => _StatusTransitionDialog(obligation: obligation, status: status),
  );

  if (note == null || !context.mounted) return;

  try {
    // Blank stays null all the way down: "no reason given" has one
    // representation, and it is not the empty string.
    final trimmed = note.trim();
    await store.mutateObligations(
      () => store.api.setObligationStatus(
        obligation.id,
        status,
        note: trimmed.isEmpty ? null : trimmed,
      ),
    );
    if (context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Obligation transitioned to $status')),
      );
      onUpdated?.call();
    }
  } catch (err) {
    if (context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Failed to update status: $err'), backgroundColor: MeshColors.statusHalted),
      );
    }
  }
}

/// Confirmation for a done/cancelled transition, with its optional reason.
///
/// Command+Enter (macOS/iOS) or Ctrl+Enter (elsewhere) submits through the
/// same path as the confirm button; plain Enter stays a newline in the note.
class _StatusTransitionDialog extends StatefulWidget {
  const _StatusTransitionDialog({required this.obligation, required this.status});

  final ObligationDto obligation;
  final String status;

  @override
  State<_StatusTransitionDialog> createState() => _StatusTransitionDialogState();
}

class _StatusTransitionDialogState extends State<_StatusTransitionDialog> {
  // Owned by the State rather than the caller: the dialog keeps rebuilding the
  // field through its exit animation, and State.dispose runs only after that.
  final _note = TextEditingController();

  @override
  void dispose() {
    _note.dispose();
    super.dispose();
  }

  bool get _isDone => widget.status == 'done';

  void _submit() => Navigator.of(context).pop(_note.text);

  KeyEventResult _onKeyEvent(FocusNode node, KeyEvent event) {
    final isApple = defaultTargetPlatform == TargetPlatform.macOS ||
        defaultTargetPlatform == TargetPlatform.iOS;
    final keyboard = HardwareKeyboard.instance;
    final matches = [LogicalKeyboardKey.enter, LogicalKeyboardKey.numpadEnter].any(
      (key) => SingleActivator(
        key,
        meta: isApple,
        control: !isApple,
        includeRepeats: false,
      ).accepts(event, keyboard),
    );
    // Mid-composition the IME owns Enter; submitting would drop its text.
    if (!matches || _note.value.composing.isValid) return KeyEventResult.ignored;
    _submit();
    return KeyEventResult.handled;
  }

  @override
  Widget build(BuildContext context) {
    final isDone = _isDone;
    final actionTitle = isDone ? 'Mark Done Obligation?' : 'Cancel Obligation?';
    // "Cancel" is clear beside "Mark Done"; cancellation needs "Dismiss" to
    // distinguish closing the dialog from confirming the destructive action.
    final dismissLabel = isDone ? 'Cancel' : 'Dismiss';
    final confirmLabel = isDone ? 'Mark Done' : 'Confirm cancellation';
    // The note is the only record of *why* this transition happened. For a
    // cancellation it is the only trace the intent ever existed, and for a
    // human-owned decision child it is the answer itself, so it is offered on
    // every transition rather than only on cancel.
    //
    // Autofocused so the shortcut works before the note field is clicked;
    // events from the note field bubble up through it too.
    return Focus(
      autofocus: true,
      skipTraversal: true,
      onKeyEvent: _onKeyEvent,
      child: AlertDialog(
        backgroundColor: MeshColors.bgSecondary,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(10),
          side: const BorderSide(color: MeshColors.border),
        ),
        title: Text(
          actionTitle,
          style: const TextStyle(color: MeshColors.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
        ),
        // SizedBox inside a scroll view, matching the create/reparent dialogs:
        // AlertDialog wraps content in IntrinsicWidth, and a TextField has no
        // bounded intrinsic width, so an unwrapped one overflows the flex.
        content: SingleChildScrollView(
          child: SizedBox(
            width: 440,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Are you sure you want to transition "${widget.obligation.heading}" to status "${widget.status}"?',
                  style: const TextStyle(color: MeshColors.textSecondary, fontSize: 13),
                ),
                const SizedBox(height: 14),
                Text(
                  isDone ? 'Why is this done? (optional)' : 'Why cancel? (optional)',
                  style: const TextStyle(color: MeshColors.textSecondary, fontSize: 12),
                ),
                const SizedBox(height: 4),
                TextField(
                  controller: _note,
                  maxLines: 3,
                  style: const TextStyle(color: MeshColors.textPrimary, fontSize: 13),
                  decoration: InputDecoration(
                    hintText: isDone
                        ? 'What became true, or the answer if this was a question.'
                        : 'Why this intent is no longer current.',
                    hintStyle: const TextStyle(color: MeshColors.textMuted, fontSize: 12),
                  ),
                ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(),
            child: Text(dismissLabel, style: const TextStyle(color: MeshColors.textSecondary)),
          ),
          ElevatedButton(
            onPressed: _submit,
            style: ElevatedButton.styleFrom(
              backgroundColor: isDone
                  ? ObligationStatusColors.done.dot
                  : ObligationStatusColors.cancelled.dot,
              foregroundColor: MeshColors.textPrimary,
            ),
            child: Text(confirmLabel),
          ),
        ],
      ),
    );
  }
}

class OwnerOption {
  final String kind;
  final String id;
  final String handle;

  OwnerOption({required this.kind, required this.id, required this.handle});
}
