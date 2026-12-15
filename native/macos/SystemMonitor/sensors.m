#import <Foundation/Foundation.h>
#import <IOKit/IOKitLib.h>
#include <sys/sysctl.h>
#include <arpa/inet.h>
#include <time.h>

// These are optional, undocumented Darwin interfaces. Only read sensor keys.
extern CFDictionaryRef IOReportCopyChannelsInGroup(CFStringRef, CFStringRef, uint64_t, uint64_t, uint64_t);
extern CFTypeRef IOReportCreateSubscription(void *, CFMutableDictionaryRef, CFMutableDictionaryRef *, uint64_t, CFTypeRef);
extern CFDictionaryRef IOReportCreateSamples(CFTypeRef, CFMutableDictionaryRef, CFTypeRef);
extern CFDictionaryRef IOReportCreateSamplesDelta(CFDictionaryRef, CFDictionaryRef, CFTypeRef);
extern CFStringRef IOReportChannelGetChannelName(CFDictionaryRef);
extern CFStringRef IOReportChannelGetUnitLabel(CFDictionaryRef);
extern int64_t IOReportSimpleGetIntegerValue(CFDictionaryRef, int);

static int count(const char *name) {
    int value = 0;
    size_t size = sizeof value;
    return sysctlbyname(name, &value, &size, NULL, 0) ? 0 : value;
}

static int gpuCores(void) {
    io_service_t gpu = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOAccelerator"));
    if (!gpu) return 0;
    id n = CFBridgingRelease(IORegistryEntryCreateCFProperty(gpu, CFSTR("gpu-core-count"), NULL, 0));
    IOObjectRelease(gpu);
    return [n isKindOfClass:NSNumber.class] ? [n intValue] : 0;
}

typedef struct {
    uint32_t key;
    uint8_t version[6];
    uint32_t limits[4];
    struct { uint32_t size, type; uint8_t flags; } info;
    uint8_t result, status, command;
    uint32_t index;
    uint8_t data[32];
} SMC;
_Static_assert(sizeof(SMC)==80, "SMC ABI");

static bool query(io_connect_t port, SMC request, SMC *reply) {
    size_t size = sizeof *reply;
    return IOConnectCallStructMethod(port, 2, &request, sizeof request, reply, &size) == KERN_SUCCESS
        && size == sizeof *reply && !reply->result;
}

static void temperatures(double *out) {
    static uint32_t keys[256];
    static int used;
    static bool scanned;
    io_service_t service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSMC"));
    if (!service) return;
    io_connect_t port;
    kern_return_t err = IOServiceOpen(service, mach_task_self(), 0, &port);
    IOObjectRelease(service);
    if (err) return;
    SMC reply;
    if (!scanned && query(port, (SMC){.key='#KEY',.command=5,.info.size=4}, &reply)) {
        scanned=true;
        uint32_t n;
        memcpy(&n, reply.data, 4);
        n = ntohl(n);
        for (uint32_t i=0; i<n && i<16384 && used<256; i++) {
            if (!query(port, (SMC){.index=i,.command=8}, &reply)) continue;
            uint32_t key = reply.key;
            if ((key>>8)!=('Tp00'>>8) && (key>>8)!=('Te00'>>8) && (key>>16)!=('Tg00'>>16)) continue;
            if (query(port,(SMC){.key=key,.command=9},&reply) && reply.info.type=='flt ' && reply.info.size==4)
                keys[used++]=key;
        }
    }
    double sum[2]={0};
    int samples[2]={0};
    for (int i=0; i<used; i++) {
        if (!query(port,(SMC){.key=keys[i],.command=5,.info.size=4},&reply)) continue;
        float c;
        memcpy(&c,reply.data,4);
        if (!(c>10 && c<130)) continue;
        int gpu=(keys[i]>>16)==('Tg00'>>16);
        sum[gpu]+=c;
        samples[gpu]++;
    }
    IOServiceClose(port);
    for (int i=0;i<2;i++) if (samples[i]) out[i]=sum[i]/samples[i];
}

static void power(double *out) {
    static CFTypeRef subscription;
    static CFMutableDictionaryRef channels;
    static CFDictionaryRef previous;
    static double last;
    if (!subscription) {
        NSDictionary *source = CFBridgingRelease(IOReportCopyChannelsInGroup(CFSTR("Energy Model"),NULL,0,0,0));
        if (!source) return;
        subscription=IOReportCreateSubscription(NULL,(__bridge CFMutableDictionaryRef)[source mutableCopy],&channels,0,NULL);
    }
    if (!subscription || !channels) return;
    CFDictionaryRef sample=IOReportCreateSamples(subscription,channels,NULL);
    if (!sample) return;
    double now=clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)/1e9;
    double seconds=now-last;
    if (previous && seconds>0.1 && seconds<10) {
        NSDictionary *diff=CFBridgingRelease(IOReportCreateSamplesDelta(previous,sample,NULL));
        for (NSDictionary *entry in diff[@"IOReportChannels"]) {
            CFDictionaryRef channel=(__bridge CFDictionaryRef)entry;
            NSString *name=(__bridge NSString *)IOReportChannelGetChannelName(channel);
            int index=[name isEqual:@"CPU Energy"]?0:[name isEqual:@"GPU Energy"]?1:-1;
            if (index<0) continue;
            NSString *unit=(__bridge NSString *)IOReportChannelGetUnitLabel(channel);
            double scale=[unit isEqual:@"mJ"]?1e-3:[unit isEqual:@"uJ"]?1e-6:[unit isEqual:@"nJ"]?1e-9:0;
            int64_t energy=IOReportSimpleGetIntegerValue(channel,0);
            if (scale && energy>=0 && (index!=0 || energy>0)) out[index]=energy*scale/seconds;
        }
    }
    if (previous) CFRelease(previous);
    previous=sample;
    last=now;
}

extern int IOReportStateGetCount(CFDictionaryRef);
extern CFStringRef IOReportStateGetNameForIndex(CFDictionaryRef,int);
extern int64_t IOReportStateGetResidency(CFDictionaryRef,int);

// M5 exposes the requested frequency of each voltage state in kHz. Match
// the state labels and table sizes before using them. IDLE contributes no time.
static void frequencies(double *out) {
    static bool initialized;
    static NSData *tables[2];
    static CFTypeRef subscription;
    static CFMutableDictionaryRef channels;
    static CFDictionaryRef previous;
    static double last;
    if (!initialized) {
        initialized=true;
        char chip[128]={0};
        size_t length=sizeof chip;
        if (sysctlbyname("machdep.cpu.brand_string",chip,&length,NULL,0) || strcmp(chip,"Apple M5")) return;
        io_registry_entry_t pmgr=IORegistryEntryFromPath(kIOMainPortDefault,"IODeviceTree:/arm-io/pmgr");
        if (!pmgr) return;
        tables[0]=CFBridgingRelease(IORegistryEntryCreateCFProperty(pmgr, CFSTR("voltage-states5-sram"),NULL,0));
        tables[1]=CFBridgingRelease(IORegistryEntryCreateCFProperty(pmgr, CFSTR("voltage-states1-sram"),NULL,0));
        IOObjectRelease(pmgr);
        for (int i=0;i<2;i++) if (![tables[i] isKindOfClass:NSData.class]) return;
        NSDictionary *source=CFBridgingRelease(IOReportCopyChannelsInGroup(CFSTR("CPU Stats"),
            CFSTR("CPU Core Performance States"),0,0,0));
        if (source) subscription=IOReportCreateSubscription(NULL,(__bridge CFMutableDictionaryRef)[source mutableCopy],&channels,0,NULL);
    }
    if (!subscription || !channels) return;
    CFDictionaryRef sample=IOReportCreateSamples(subscription,channels,NULL);
    if (!sample) return;
    double now=clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)/1e9;
    if (previous && now-last>0.1 && now-last<10) {
        NSDictionary *delta=CFBridgingRelease(IOReportCreateSamplesDelta(previous,sample,NULL));
        double weighted[2]={0},active[2]={0};
        for (NSDictionary *entry in delta[@"IOReportChannels"]) {
            CFDictionaryRef channel=(__bridge CFDictionaryRef)entry;
            NSString *name=(__bridge NSString *)IOReportChannelGetChannelName(channel);
            int group=[name hasPrefix:@"PCPU"]?0:[name hasPrefix:@"ECPU"]?1:-1;
            if (group<0) continue;
            int n=IOReportStateGetCount(channel)-1;
            if (n<=0 || n>64 || tables[group].length!=8u*n) continue;
            const uint32_t *states=tables[group].bytes;
            double sum=0, ticks=0;
            for (int i=0;i<n;i++) {
                NSString *label=(__bridge NSString *)IOReportStateGetNameForIndex(channel,i+1);
                if (![label hasPrefix:[NSString stringWithFormat:@"V%dP",i]]) { ticks=0; break; }
                int64_t time=IOReportStateGetResidency(channel,i+1);
                if (time<=0) continue;
                sum+=(double)time*states[2*i];
                ticks+=time;
            }
            if (ticks>0) {weighted[group]+=sum;active[group]+=ticks;}
        }
        for (int i=0;i<2;i++) if (active[i]>0) out[i]=weighted[i]/active[i]/1e6;
    }
    if (previous) CFRelease(previous);
    previous=sample;
    last=now;
}

// Invoked serially on a background thread. NaN means an unavailable channel.
void monitorSensorsV2(double *out) {
    @autoreleasepool {
        static int fast, efficient, gpu;
        if (!fast) {
            fast=count("hw.perflevel0.physicalcpu");
            efficient=count("hw.perflevel1.physicalcpu");
            gpu=gpuCores();
        }
        out[0]=fast;out[1]=efficient;out[2]=gpu;
        temperatures(out+3);
        power(out+5);
        frequencies(out+7);
    }
}
