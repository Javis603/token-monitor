#!/bin/sh
set -eu
cd "$(dirname "$0")"
clang -O2 -fobjc-arc -dynamiclib hover.m -framework Cocoa -framework QuartzCore -framework Metal -o hover.dylib
clang -O2 -fobjc-arc -dynamiclib processIcons.m -framework Cocoa -o processIcons.dylib
clang -O2 -fobjc-arc -dynamiclib sensors.m -framework Foundation -framework IOKit -lIOReport -o sensors.dylib
