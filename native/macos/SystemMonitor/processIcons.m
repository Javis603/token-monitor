#import <Cocoa/Cocoa.h>

// Ask Launch Services for the application bundle's own icon. Keep the render
// size bounded, even if the icon contains high-resolution representations.
int copyMonitorIcon(const char *path, void *output, int capacity) {
    @autoreleasepool {
        NSString *bundle = [NSString stringWithUTF8String:path];
        if (!bundle || ![NSThread isMainThread]) return 0;
        NSImage *icon = [NSWorkspace.sharedWorkspace iconForFile:bundle];
        if (!icon) return 0;
        NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc]
            initWithBitmapDataPlanes:NULL pixelsWide:40 pixelsHigh:40
            bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
            colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        NSGraphicsContext *context = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
        if (!context) return 0;
        [NSGraphicsContext saveGraphicsState];
        NSGraphicsContext.currentContext = context;
        [icon drawInRect:NSMakeRect(0,0,40,40)];
        [NSGraphicsContext restoreGraphicsState];
        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        if (!png || png.length > capacity) return 0;
        memcpy(output, png.bytes, png.length);
        return (int)png.length;
    }
}
