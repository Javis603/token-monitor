#import <Cocoa/Cocoa.h>
#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>
#import <stdatomic.h>
@interface TMHoverTrace:NSView
@end
@implementation TMHoverTrace
-(NSView*)hitTest:(NSPoint)p{return nil;}
@end
static id<MTLDevice> device;
static id<MTLCommandQueue> queue;
static id<MTLRenderPipelineState> pipeline;
static CAMetalLayer *layer;
static id<MTLBuffer> lines,points;
static NSView *panel; static __weak NSView *host;
static int count;
static atomic_int success;
static float uni[4];
int successCount(void){return atomic_load(&success);}
int startPlot(void *handle,const char *srcpath) {
 @autoreleasepool{
 device=MTLCreateSystemDefaultDevice();if(!device)return -1;
 queue=[device newCommandQueue];
 NSError *err=nil;NSString *src=[NSString stringWithContentsOfFile:[NSString stringWithUTF8String:srcpath] encoding:NSUTF8StringEncoding error:&err];
 id<MTLLibrary> lib=[device newLibraryWithSource:src options:nil error:&err];
 if(!lib){NSLog(@"%@",err);return -2;}
 MTLRenderPipelineDescriptor *d=[MTLRenderPipelineDescriptor new];d.vertexFunction=[lib newFunctionWithName:@"vs"];d.fragmentFunction=[lib newFunctionWithName:@"fs"];
 MTLRenderPipelineColorAttachmentDescriptor *color=d.colorAttachments[0];
 color.pixelFormat=MTLPixelFormatBGRA8Unorm;color.blendingEnabled=YES;
 color.sourceRGBBlendFactor=MTLBlendFactorOne;color.sourceAlphaBlendFactor=MTLBlendFactorOne;
 color.destinationRGBBlendFactor=MTLBlendFactorOneMinusSourceAlpha;color.destinationAlphaBlendFactor=MTLBlendFactorOneMinusSourceAlpha;
 pipeline=[device newRenderPipelineStateWithDescriptor:d error:&err];if(!pipeline){NSLog(@"%@",err);return -3;}
 host=(__bridge NSView*)handle;
 return 1;
 }}
void hidePlot(void){
 [panel removeFromSuperview];panel=nil;layer=nil;lines=nil;points=nil;count=0;
}
void setPlot(double x,double y,double w,double h,void *a,int n,void *p,int m){
 @autoreleasepool {
 if(!panel||uni[3]!=host.window.backingScaleFactor||uni[0]!=w||uni[1]!=h){
 hidePlot();
 panel=[[TMHoverTrace alloc]initWithFrame:NSMakeRect(x,host.isFlipped?y:host.bounds.size.height-y-h,w,h)];
 layer=[CAMetalLayer layer];layer.device=device;layer.opaque=NO;layer.pixelFormat=MTLPixelFormatBGRA8Unorm;
 panel.layer=layer;panel.wantsLayer=YES;[host addSubview:panel];
 uni[0]=w;uni[1]=h;uni[3]=host.window.backingScaleFactor;
 layer.drawableSize=CGSizeMake(w*uni[3],h*uni[3]);
 }
 panel.frame=NSMakeRect(x,host.isFlipped?y:host.bounds.size.height-y-h,w,h);
 count=n;lines=[device newBufferWithBytes:a length:n*64 options:MTLResourceStorageModeShared];points=[device newBufferWithBytes:p length:m*8 options:MTLResourceStorageModeShared];
 }}
int drawPlot(float t){
 @autoreleasepool{
 if(!count)return 0;
 id<CAMetalDrawable> dr=[layer nextDrawable];if(!dr)return 0;
 MTLRenderPassDescriptor *pass=[MTLRenderPassDescriptor renderPassDescriptor];pass.colorAttachments[0].texture=dr.texture;pass.colorAttachments[0].loadAction=MTLLoadActionClear;pass.colorAttachments[0].clearColor=MTLClearColorMake(0,0,0,0);pass.colorAttachments[0].storeAction=MTLStoreActionStore;
 uni[2]=t;
 id<MTLCommandBuffer> cb=[queue commandBuffer];id<MTLRenderCommandEncoder> enc=[cb renderCommandEncoderWithDescriptor:pass];[enc setRenderPipelineState:pipeline];
 [enc setVertexBytes:uni length:16 atIndex:0];[enc setFragmentBytes:uni length:16 atIndex:0];
 [enc setVertexBuffer:lines offset:0 atIndex:1];[enc setVertexBuffer:points offset:0 atIndex:2];
 [enc setFragmentBuffer:lines offset:0 atIndex:1];[enc setFragmentBuffer:points offset:0 atIndex:2];
 [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6 instanceCount:count];[enc endEncoding];
 [cb addCompletedHandler:^(id<MTLCommandBuffer> c){if(c.status==MTLCommandBufferStatusCompleted)atomic_fetch_add(&success,1);else NSLog(@"plot error %@",c.error);}];
 [cb presentDrawable:dr];[cb commit];return 1;
 }}
