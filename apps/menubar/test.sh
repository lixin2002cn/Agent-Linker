#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/agent-linker-menubar.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
/usr/bin/xcrun --sdk macosx swiftc -swift-version 5 -parse-as-library \
  -target "$(/usr/bin/uname -m)-apple-macos13.0" -lsqlite3 \
  Sources/Connector.swift Tests/ConnectorTests.swift -o "$work/ConnectorTests"
"$work/ConnectorTests" "$work"

/usr/bin/xcrun --sdk macosx swiftc -swift-version 5 -parse-as-library \
  -target "$(/usr/bin/uname -m)-apple-macos13.0" -lsqlite3 -framework AppKit -framework SwiftUI \
  Sources/{Connector,Profiles,CredentialSource,ManagedConnector,AgentDirectory,MenuState,Panel,ProfileEditor,DirectoryViews}.swift \
  Tests/ManagedTests.swift -o "$work/ManagedTests"
"$work/ManagedTests" "$work"
