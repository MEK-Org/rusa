// Flutter 3.50 deprecates the SDK's `package:flutter/material.dart` in favour
// of the standalone `material_ui` package (#1385). Moving the dashboard onto
// `material_ui` is a separate migration, so the dashboard keeps the SDK library
// and imports it through this one re-export. This file carries the only
// suppression, so `flutter analyze` still reports every other deprecation,
// including any direct import of the SDK library elsewhere.
// ignore: deprecated_member_use
export 'package:flutter/material.dart';
