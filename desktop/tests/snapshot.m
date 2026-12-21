// Built only into the synthetic macOS benchmark. Capture this WKWebView, never the display.
#import <WebKit/WebKit.h>

void fern_test_snapshot(void *web, const char *output) {
    WKWebView *view = (__bridge WKWebView *)web;
    NSString *path = [NSString stringWithUTF8String:output];
    WKSnapshotConfiguration *config = [WKSnapshotConfiguration new];
    config.afterScreenUpdates = YES;
    config.snapshotWidth = @(MIN(840, NSWidth(view.bounds)));
    [view takeSnapshotWithConfiguration:config completionHandler:^(NSImage *image, NSError *error) {
        if (!image || error) return;
        NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
        NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        [png writeToFile:path atomically:YES];
    }];
}
