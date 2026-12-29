#pragma once
#include "CoreMinimal.h"
#include "EngineUtils.h"
#include "Engine/World.h"
#include "Engine/StaticMesh.h"
#include "Engine/SkeletalMesh.h"
#include "Engine/SceneCapture2D.h"
#include "Engine/TextureRenderTarget2D.h"
#include "Animation/AnimSequence.h"
#include "GameFramework/Character.h"
#include "GameFramework/CharacterMovementComponent.h"
#include "GameFramework/PlayerStart.h"
#include "GameFramework/WorldSettings.h"
#include "Components/CapsuleComponent.h"
#include "Components/SkeletalMeshComponent.h"
#include "Components/StaticMeshComponent.h"
#include "Components/SceneCaptureComponent2D.h"
#include "Kismet/GameplayStatics.h"
#include "Kismet/KismetMathLibrary.h"
#include "Materials/MaterialInterface.h"
#include "Misc/FileHelper.h"
#include "Misc/Paths.h"
#include "Misc/Guid.h"
#include "HAL/FileManager.h"
#include "HAL/IConsoleManager.h"
#include "HAL/PlatformTime.h"
#include "Containers/Ticker.h"
#include "Dom/JsonObject.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "Serialization/JsonWriter.h"
#include "IImageWrapper.h"
#include "IImageWrapperModule.h"
#include "Modules/ModuleManager.h"
#include "CityAbnormalPeopleAnimInstance.h"
#include <chrono>

namespace CityRuntimeBridge {

static constexpr double CapsuleHalfHeightM = 0.88;
static constexpr double GroundClearanceM = 0.025;
static constexpr double PersonSeparationM = 30.0;
static constexpr double RoadCellM = 4.0;
static constexpr int32 PursuitWidth = 640;
static constexpr int32 PursuitHeight = 360;
static constexpr float PursuitFov = 44.0f;
static constexpr int32 ObserverWidth = 800;
static constexpr int32 ObserverHeight = 450;

struct FPoly2D {
    TArray<FVector2D> Pts;
    TArray<double> CumDist;
    double TotalLen = 0.0;
    bool bClosed = true;

    void Build(const TArray<FVector2D>& InPts, bool bInClosed) {
        Pts.Reset();
        CumDist.Reset();
        TotalLen = 0.0;
        bClosed = bInClosed;
        for (const FVector2D& P : InPts) {
            if (Pts.Num() == 0 || FVector2D::Distance(Pts.Last(), P) > 1e-4) Pts.Add(P);
        }
        if (bClosed && Pts.Num() > 1 && FVector2D::Distance(Pts[0], Pts.Last()) > 1e-4) {
            Pts.Add(Pts[0]);
        }
        if (Pts.Num() == 0) return;
        CumDist.Add(0.0);
        for (int32 i = 1; i < Pts.Num(); ++i) {
            TotalLen += FVector2D::Distance(Pts[i - 1], Pts[i]);
            CumDist.Add(TotalLen);
        }
    }

    void Sample(double S, double Offset, FVector2D& OutXY, double& OutYaw) const {
        if (Pts.Num() < 2 || TotalLen <= 1e-6) {
            OutXY = Pts.Num() ? Pts[0] : FVector2D::ZeroVector;
            OutYaw = 0.0;
            return;
        }
        if (bClosed) {
            S = FMath::Fmod(S, TotalLen);
            if (S < 0.0) S += TotalLen;
        } else {
            S = FMath::Clamp(S, 0.0, TotalLen);
        }
        int32 Lo = 0, Hi = CumDist.Num() - 1;
        while (Lo + 1 < Hi) {
            int32 Mid = (Lo + Hi) / 2;
            if (CumDist[Mid] <= S) Lo = Mid; else Hi = Mid;
        }
        double SegLen = CumDist[Lo + 1] - CumDist[Lo];
        double T = SegLen > 1e-6 ? FMath::Clamp((S - CumDist[Lo]) / SegLen, 0.0, 1.0) : 0.0;
        FVector2D A = Pts[Lo], B = Pts[Lo + 1];
        FVector2D Dir = (B - A);
        double Len = Dir.Size();
        if (Len > 1e-6) Dir /= Len; else Dir = FVector2D(1.0, 0.0);
        OutYaw = FMath::Atan2(Dir.Y, Dir.X);
        // Right normal in UE XY (+X forward, +Y right)
        FVector2D Right(-Dir.Y, Dir.X);
        OutXY = FMath::Lerp(A, B, T) + Right * Offset;
    }

    double CurveSpeedLimit(double S, double CurSpeed, double LatAccel, double MaxSpeed) const {
        if (Pts.Num() < 3 || TotalLen <= 1e-6) return MaxSpeed;
        double Cap = MaxSpeed;
        double Look = FMath::Clamp(CurSpeed * 1.1, 10.0, 35.0);
        for (double D = 2.0; D <= Look; D += 4.0) {
            FVector2D P0, P1;
            double Y0 = 0.0, Y1 = 0.0;
            Sample(S + D - 2.0, 0.0, P0, Y0);
            Sample(S + D + 2.0, 0.0, P1, Y1);
            double DY = FMath::Atan2(FMath::Sin(Y1 - Y0), FMath::Cos(Y1 - Y0));
            double Curv = FMath::Abs(DY) / 4.0;
            if (Curv > 1e-4) {
                Cap = FMath::Min(Cap, (double)FMath::Sqrt((float)(LatAccel / Curv)));
            }
        }
        return FMath::Max(Cap, 4.0);
    }
};

struct FVehicleRec {
    FString Id;
    TWeakObjectPtr<AActor> Actor;
    FString ZoneId, ZoneName, Tile;
    TArray<FVector2D> RawRoute;
    FPoly2D Loop;
    FPoly2D EscapePoly;
    bool bUsingEscape = false;
    bool bEscaping = false;
    bool bHasEscapeSpeedLimit = false;
    double EscapeSpeedLimitKmh = 0.0;

    FString Behavior = TEXT("speeding");
    FString ActiveBehavior = TEXT("speeding");
    FString InterceptState; // "", "braking", "stopped"
    FString Guard;
    FString Error;

    double SpeedingKmh = 104.4;
    double WrongWayOffsetM = 3.0;
    double Accel = 5.5;
    double Braking = 8.5;
    double LatAccel = 5.4;
    double LiftM = 0.015;

    double Progress = 0.0;
    double Speed = 0.0;
    double Offset = 0.0;
    double MixedTimer = 22.0;
    FVector2D XY = FVector2D::ZeroVector;
    double Z = 0.0;
    double Yaw = 0.0;
    FRandomStream Rng;
};

struct FPendingVehicle {
    FString Id, ZoneId, ZoneName, Tile;
    TArray<FVector2D> Route;
    double SpeedingKmh = 104.4, WrongWayOffsetM = 3.0, Accel = 5.5, Braking = 8.5, LatAccel = 5.4, LiftM = 0.015;
    double Z = 0.0;
};

struct FPersonRec {
    FString Id, Kind, ZoneId, ZoneName;
    TWeakObjectPtr<ACharacter> Actor;
    TWeakObjectPtr<AActor> Weapon;
    TWeakObjectPtr<UCityAbnormalPeopleAnimInstance> Anim;
    TArray<FVector2D> Route;
    int32 RouteIndex = 1;
    FVector2D XY = FVector2D::ZeroVector;
    double Z = 0.0;
    double Yaw = 0.0;
    double Age = 0.0;
    double PhaseRemaining = 3.0;
    double CollapseLength = 2.37;
    int32 Action = 0;
    bool bExternal = false;
    FString Error;
    FRandomStream Rng;
};

struct FRoadPatch {
    bool bValid = false;
    int32 Kx = 0, Ky = 0, Kz = 0;
    FVector PointM = FVector::ZeroVector;
    FVector Normal = FVector::UpVector;
    double Bounds[4] = {0, 0, 0, 0};
};

// Global runtime state (Game Thread only)
static TWeakObjectPtr<UWorld> ActiveWorld;
static FString SessionId;
static TSet<FString> ReservedNames;

static TMap<FString, FPendingVehicle> PendingVehicles;
static TMap<FString, FVehicleRec> Vehicles;

static TMap<FString, FPersonRec> PendingPeople;
static TMap<FString, FPersonRec> People;
static TMap<FString, FString> DemoTargets; // "zone_id|kind" -> person_id

static TMap<FString, FRoadPatch> RoadSurfaces;
static TMap<FString, double> SidewalkCache;

// Cameras
static TWeakObjectPtr<ASceneCapture2D> ObserverCam;
static TWeakObjectPtr<USceneCaptureComponent2D> ObserverCap;
static UTextureRenderTarget2D* ObserverRT = nullptr;
static FString ObserverTargetId;
static double ObserverLease = 0.0;
static FString ObserverError;

static TWeakObjectPtr<ASceneCapture2D> PursuitCam;
static TWeakObjectPtr<USceneCaptureComponent2D> PursuitCap;
static UTextureRenderTarget2D* PursuitRT = nullptr;
static FString PursuitSession;
static double PursuitLease = 0.0;

static FDelegateHandle TickerHandle;
static double LastSimTime = 0.0;
static double Accumulator = 0.0;

static FVector OriginM(UWorld* W) {
    return FVector(W->OriginLocation) / 100.0f;
}

static FVector WorldToLocalCm(UWorld* W, double Xm, double Ym, double Zm) {
    return FVector((float)(Xm * 100.0 - W->OriginLocation.X),
                   (float)(Ym * 100.0 - W->OriginLocation.Y),
                   (float)(Zm * 100.0 - W->OriginLocation.Z));
}

static FVector LocalCmToWorldM(UWorld* W, const FVector& L) {
    return FVector((L.X + W->OriginLocation.X) / 100.0f,
                   (L.Y + W->OriginLocation.Y) / 100.0f,
                   (L.Z + W->OriginLocation.Z) / 100.0f);
}

static void StopObserverCamera() {
    if (ObserverCam.IsValid()) ObserverCam->Destroy();
    ObserverCam.Reset();
    ObserverCap.Reset();
    if (ObserverRT) {
        ObserverRT->RemoveFromRoot();
        ObserverRT = nullptr;
    }
    ObserverTargetId.Empty();
}

static void StopPursuitCamera() {
    if (PursuitCam.IsValid()) PursuitCam->Destroy();
    PursuitCam.Reset();
    PursuitCap.Reset();
    if (PursuitRT) {
        PursuitRT->RemoveFromRoot();
        PursuitRT = nullptr;
    }
    PursuitSession.Empty();
}

static void ResetAllForWorld(UWorld* W) {
    StopObserverCamera();
    StopPursuitCamera();
    PendingVehicles.Empty();
    Vehicles.Empty();
    PendingPeople.Empty();
    People.Empty();
    DemoTargets.Empty();
    RoadSurfaces.Empty();
    SidewalkCache.Empty();
    ReservedNames.Empty();
    ActiveWorld = W;
    SessionId = FGuid::NewGuid().ToString(EGuidFormats::Digits);
    LastSimTime = W ? W->GetTimeSeconds() : 0.0;
    Accumulator = 0.0;
    ObserverError.Empty();

    if (W) {
        for (TActorIterator<AActor> It(W); It; ++It) ReservedNames.Add(It->GetName());
        UKismetSystemLibrary::ExecuteConsoleCommand(W, TEXT("citypeople stop"), nullptr);
        UKismetSystemLibrary::ExecuteConsoleCommand(W, TEXT("citynpc.abnormal return"), nullptr);
        UKismetSystemLibrary::ExecuteConsoleCommand(W, TEXT("citynpc.abnormal stop"), nullptr);
        for (TActorIterator<AActor> It(W); It; ++It) {
            AActor* A = *It;
            if (!IsValid(A)) continue;
            bool bNative = A->ActorHasTag(TEXT("CityAbnormalVehicle")) || A->ActorHasTag(TEXT("CityAbnormalPerson"));
            bool bScript = A->ActorHasTag(TEXT("CityScriptAbnormalVehicle")) || A->ActorHasTag(TEXT("CityScriptAbnormalPerson"));
            if (bNative && !bScript) A->Destroy();
        }
    }
}

static void EnsureWorld(UWorld* W) {
    if (!ActiveWorld.IsValid() || ActiveWorld.Get() != W) {
        ResetAllForWorld(W);
    }
    // Prune dead actors
    TArray<FString> DeadV;
    for (auto& Pair : Vehicles) if (!Pair.Value.Actor.IsValid()) DeadV.Add(Pair.Key);
    for (const FString& K : DeadV) Vehicles.Remove(K);

    TArray<FString> DeadP;
    for (auto& Pair : People) if (!Pair.Value.Actor.IsValid()) DeadP.Add(Pair.Key);
    for (const FString& K : DeadP) {
        const FPersonRec& P = People[K];
        FString DKey = P.ZoneId + TEXT("|") + P.Kind;
        if (DemoTargets.FindRef(DKey) == K) DemoTargets.Remove(DKey);
        if (P.Weapon.IsValid()) P.Weapon->Destroy();
        People.Remove(K);
    }
}

static bool ExportRTToPng(UTextureRenderTarget2D* RT, const FString& FullPath) {
    if (!RT) return false;
    FTextureRenderTargetResource* Res = RT->GameThread_GetRenderTargetResource();
    if (!Res) return false;
    TArray<FColor> Pixels;
    FReadSurfaceDataFlags Flags(RCM_UNorm);
    Flags.SetLinearToGamma(false);
    if (!Res->ReadPixels(Pixels, Flags) || Pixels.Num() == 0) return false;
    for (FColor& C : Pixels) C.A = 255;
    IImageWrapperModule& ImgMod = FModuleManager::LoadModuleChecked<IImageWrapperModule>(FName("ImageWrapper"));
    TSharedPtr<IImageWrapper> Wrapper = ImgMod.CreateImageWrapper(EImageFormat::PNG);
    if (!Wrapper.IsValid()) return false;
    if (!Wrapper->SetRaw(Pixels.GetData(), Pixels.Num() * sizeof(FColor), RT->SizeX, RT->SizeY, ERGBFormat::BGRA, 8)) return false;
    const TArray64<uint8>& Png = Wrapper->GetCompressed(100);
    IFileManager::Get().MakeDirectory(*FPaths::GetPath(FullPath), true);
    FString Tmp = FullPath + TEXT(".tmp");
    if (!FFileHelper::SaveArrayToFile(Png, *Tmp)) return false;
    return IFileManager::Get().Move(*FullPath, *Tmp);
}

static void HideCityTrees(UWorld* W, USceneCaptureComponent2D* Cap) {
    if (!W || !Cap) return;
    for (TActorIterator<AActor> Obj(W); Obj; ++Obj) {
        TInlineComponentArray<UStaticMeshComponent*> Parts(*Obj);
        for (auto* Part : Parts) {
            UStaticMesh* Mesh = Part->GetStaticMesh();
            if (Mesh && Mesh->GetPathName().StartsWith(TEXT("/Game/Carla/Static/Vegetation/Trees/"))) {
                Cap->HiddenComponents.AddUnique(Part);
            }
        }
    }
}

// Road surface raycast (matching traffic_pipeline.py::_trace_road)
static bool TraceRoad(UWorld* W, const FCollisionQueryParams& BaseParams, const FVector& StartIn, const FVector& EndIn, FVector& OutWorldM, FVector& OutNormal) {
    FVector Start = StartIn;
    FVector Dir = EndIn - StartIn;
    float Len = Dir.Size();
    if (Len < 1e-3f) return false;
    Dir /= Len;

    FCollisionObjectQueryParams ObjParams(ECC_WorldStatic);
    FCollisionQueryParams Params = BaseParams;
    Params.bTraceComplex = true;
    Params.bReturnFaceIndex = true;

    for (int32 Step = 0; Step < 24; ++Step) {
        FHitResult Hit;
        if (!W->LineTraceSingleByObjectType(Hit, Start, EndIn, ObjParams, Params)) return false;
        UPrimitiveComponent* Comp = Hit.GetComponent();
        UStaticMeshComponent* SMC = Cast<UStaticMeshComponent>(Comp);
        UStaticMesh* Mesh = SMC ? SMC->GetStaticMesh() : nullptr;
        FString Desc = Mesh ? Mesh->GetPathName() : FString();
        bool bRoad = Desc.Contains(TEXT("Roads_Road_")) || Desc.Contains(TEXT("Roads_Marking_"));
        if (!bRoad && SMC && (Desc.Contains(TEXT("RN_R")) || Desc.Contains(TEXT("RN_J")) || Desc.Contains(TEXT("SM_RoadBake")) || Desc.Contains(TEXT("SM_CityRoadSection")))) {
            int32 SecIdx = 0;
            UMaterialInterface* Mat = SMC->GetMaterialFromCollisionFaceIndex(Hit.FaceIndex, SecIdx);
            FString MatStr = Mat ? Mat->GetPathName().ToLower() : FString();
            bRoad = MatStr.Contains(TEXT("road")) || MatStr.Contains(TEXT("asphalt")) || MatStr.Contains(TEXT("marking"));
        }
        if (bRoad && Hit.ImpactNormal.Z >= 0.65f) {
            OutWorldM = LocalCmToWorldM(W, Hit.ImpactPoint);
            OutNormal = Hit.ImpactNormal;
            return true;
        }
        FString Low = Desc.ToLower();
        if (!(Low.Contains(TEXT("tree")) || Low.Contains(TEXT("vegetation")) || Low.Contains(TEXT("lamp")) ||
              Low.Contains(TEXT("pole")) || Low.Contains(TEXT("/static/car/")) || Low.Contains(TEXT("/vehicles/")))) {
            return false;
        }
        Start = Hit.ImpactPoint + Dir * 5.0f;
    }
    return false;
}

static bool TraceGroundDown(UWorld* W, double Xm, double Ym, double& OutZm) {
    FCollisionQueryParams Params(SCENE_QUERY_STAT(CityBridgeRoad), true);
    Params.bReturnFaceIndex = true;
    for (TActorIterator<APawn> It(W); It; ++It) Params.AddIgnoredActor(*It);
    for (auto& Pair : Vehicles) if (Pair.Value.Actor.IsValid()) Params.AddIgnoredActor(Pair.Value.Actor.Get());
    FVector Start = WorldToLocalCm(W, Xm, Ym, 1000.0);
    FVector End = WorldToLocalCm(W, Xm, Ym, -1000.0);
    FVector Pt, Norm;
    if (TraceRoad(W, Params, Start, End, Pt, Norm)) {
        OutZm = Pt.Z;
        return true;
    }
    // Fallback generic WorldStatic visibility trace
    FHitResult H;
    if (W->LineTraceSingleByObjectType(H, Start, End, FCollisionObjectQueryParams(ECC_WorldStatic), Params) && H.ImpactNormal.Z >= 0.65f) {
        OutZm = (H.ImpactPoint.Z + W->OriginLocation.Z) / 100.0;
        return true;
    }
    return false;
}

static bool TraceSidewalk(UWorld* W, const FVector2D& XY, double& OutZ) {
    FString Key = FString::Printf(TEXT("%.2f,%.2f"), XY.X, XY.Y);
    if (double* Cached = SidewalkCache.Find(Key)) {
        OutZ = *Cached;
        return true;
    }
    FVector Start = WorldToLocalCm(W, XY.X, XY.Y, 1000.0);
    FVector End = WorldToLocalCm(W, XY.X, XY.Y, -1000.0);
    FCollisionObjectQueryParams ObjParams(ECC_WorldStatic);
    FCollisionQueryParams Params(SCENE_QUERY_STAT(CityBridgeSidewalk), true);
    Params.bReturnFaceIndex = true;

    for (int32 Step = 0; Step < 24; ++Step) {
        FHitResult Hit;
        if (!W->LineTraceSingleByObjectType(Hit, Start, End, ObjParams, Params)) return false;
        UStaticMeshComponent* SMC = Cast<UStaticMeshComponent>(Hit.GetComponent());
        UStaticMesh* Mesh = SMC ? SMC->GetStaticMesh() : nullptr;
        FString Desc = Mesh ? Mesh->GetPathName().ToLower() : FString();
        FString MatStr;
        if (SMC && Hit.FaceIndex >= 0) {
            int32 SecIdx = 0;
            if (UMaterialInterface* Mat = SMC->GetMaterialFromCollisionFaceIndex(Hit.FaceIndex, SecIdx))
                MatStr = Mat->GetPathName().ToLower();
        }
        FString Combined = Desc + TEXT(" ") + MatStr;
        bool bPave = Combined.Contains(TEXT("sidewalk")) || Combined.Contains(TEXT("side_walk")) ||
                     Combined.Contains(TEXT("pavement")) || Combined.Contains(TEXT("footpath")) || Combined.Contains(TEXT("walkway"));
        if (bPave) {
            if (Hit.ImpactNormal.Z < 0.75f) return false;
            OutZ = (Hit.ImpactPoint.Z + W->OriginLocation.Z) / 100.0;
            if (SidewalkCache.Num() > 16000) SidewalkCache.Empty();
            SidewalkCache.Add(Key, OutZ);
            return true;
        }
        if (Desc.Contains(TEXT("roads_road_")) || Desc.Contains(TEXT("roads_marking_"))) return false;
        Start = FVector(Start.X, Start.Y, Hit.ImpactPoint.Z - 2.0f);
    }
    return false;
}

static bool SidewalkSupport(UWorld* W, const FVector2D& XY, double Yaw, bool bPatient, double& OutZ) {
    double Z = 0.0;
    if (!TraceSidewalk(W, XY, Z)) return false;
    double C = FMath::Cos(Yaw), S = FMath::Sin(Yaw);
    double Tol = bPatient ? 0.06 : 0.15;
    TArray<double> Xs = bPatient ? TArray<double>{-1.6, 0.0, 1.6} : TArray<double>{-0.3, 0.3};
    TArray<double> Ys = bPatient ? TArray<double>{-0.9, 0.0, 0.9} : TArray<double>{-0.3, 0.3};
    for (double X : Xs) {
        for (double Y : Ys) {
            double H = 0.0;
            if (!TraceSidewalk(W, FVector2D(XY.X + X * C - Y * S, XY.Y + X * S + Y * C), H) || FMath::Abs(H - Z) > Tol)
                return false;
        }
    }
    OutZ = Z;
    return true;
}

static bool PersonClearance(UWorld* W, const FVector2D& XY, double Z, AActor* Ignored, const FVector2D* EndXY, bool bPatient, double Yaw) {
    FCollisionObjectQueryParams ObjParams;
    ObjParams.AddObjectTypesToQuery(ECC_WorldStatic);
    ObjParams.AddObjectTypesToQuery(ECC_WorldDynamic);
    ObjParams.AddObjectTypesToQuery(ECC_Pawn);
    FCollisionQueryParams Params(SCENE_QUERY_STAT(CityBridgeClear), false);
    if (Ignored) Params.AddIgnoredActor(Ignored);

    FVector A = WorldToLocalCm(W, XY.X, XY.Y, Z + 0.9);
    FVector B = EndXY ? WorldToLocalCm(W, EndXY->X, EndXY->Y, Z + 0.9) : A;
    FHitResult H;
    if (W->SweepSingleByObjectType(H, A, B, FQuat::Identity, ObjParams, FCollisionShape::MakeCapsule(35.f, 85.f), Params))
        return false;
    if (bPatient) {
        FVector Center = WorldToLocalCm(W, XY.X, XY.Y, Z + 0.6);
        FQuat Rot = FRotator(0.f, (float)FMath::RadiansToDegrees(Yaw), 0.f).Quaternion();
        if (W->SweepSingleByObjectType(H, Center, Center, Rot, ObjParams, FCollisionShape::MakeBox(FVector(160.f, 90.f, 55.f)), Params))
            return false;
    }
    return true;
}

static double RouteDist2D(const FVector2D& Pt, const TArray<FVector2D>& Route) {
    double Best = 1e9;
    for (int32 i = 0; i + 1 < Route.Num(); ++i) {
        FVector2D A = Route[i], B = Route[i + 1];
        FVector2D AB = B - A;
        double LenSq = AB.SizeSquared();
        double T = LenSq > 1e-9 ? FMath::Clamp(FVector2D::DotProduct(Pt - A, AB) / LenSq, 0.0, 1.0) : 0.0;
        Best = FMath::Min(Best, (double)FVector2D::Distance(Pt, A + AB * T));
    }
    return Best;
}

static void PlacePerson(UWorld* W, AActor* Actor, const FVector2D& XY, double Z, double Yaw, bool bSweep) {
    FVector Loc = WorldToLocalCm(W, XY.X, XY.Y, Z + CapsuleHalfHeightM + GroundClearanceM);
    FRotator Rot(0.f, (float)FMath::RadiansToDegrees(Yaw), 0.f);
    Actor->SetActorLocationAndRotation(Loc, Rot, bSweep, nullptr, ETeleportType::TeleportPhysics);
}

static void UpdateWeaponTransform(FPersonRec& P) {
    if (!P.Weapon.IsValid() || !P.Actor.IsValid()) return;
    USkeletalMeshComponent* Mesh = P.Actor->GetMesh();
    if (!Mesh) return;
    static const FName SIdx(TEXT("crl_handIndex__R")), SPky(TEXT("crl_handPinky__R")),
                       SMid(TEXT("crl_handMiddle__R")), SJnt(TEXT("crl_handMiddle01__R"));
    if (!Mesh->DoesSocketExist(SIdx) || !Mesh->DoesSocketExist(SPky) || !Mesh->DoesSocketExist(SMid) || !Mesh->DoesSocketExist(SJnt))
        return;
    FVector Index = Mesh->GetSocketLocation(SIdx);
    FVector Pinky = Mesh->GetSocketLocation(SPky);
    FVector Middle = Mesh->GetSocketLocation(SMid);
    FVector Joint = Mesh->GetSocketLocation(SJnt);
    FVector Blade = (Index - Pinky).GetSafeNormal();
    FVector Along = (Joint - Middle).GetSafeNormal();
    if (Blade.IsNearlyZero() || Along.IsNearlyZero()) return;
    FVector Normal = FVector::CrossProduct(Blade, Along).GetSafeNormal();
    if (Normal.IsNearlyZero()) return;
    FVector Center = (Index + Pinky) * 0.5f + (Joint - Middle) * 0.35f - Normal * 2.2f;
    FRotator Rot = UKismetMathLibrary::MakeRotFromXZ(Blade, Normal);
    P.Weapon->SetActorLocationAndRotation(Center, Rot, false, nullptr, ETeleportType::TeleportPhysics);
}

static void StepPerson(UWorld* W, FPersonRec& P, double Dt) {
    if (!P.Error.IsEmpty() || P.bExternal || !P.Actor.IsValid() || !P.Anim.IsValid()) return;
    P.Age += Dt;
    if (P.Kind == TEXT("patient")) {
        P.Action = P.Age < 6.0 ? 4 : (P.Age < 6.0 + P.CollapseLength ? 5 : 6);
        P.Anim->ActionIndex = P.Action;
        P.Anim->GroundSpeed = 0.0f;
        return;
    }
    P.PhaseRemaining -= Dt;
    if (P.PhaseRemaining <= 0.0) {
        if (P.Action == 0 || P.Action == 3) {
            P.Action = P.Rng.FRand() < 0.35f ? 2 : 1;
            P.PhaseRemaining = P.Rng.FRandRange(6.0f, 10.0f);
        } else {
            P.Action = P.Rng.FRand() < 0.60f ? 3 : 0;
            P.PhaseRemaining = P.Rng.FRandRange(2.5f, 4.5f);
        }
    }
    if ((P.Action != 1 && P.Action != 2) || P.Route.Num() < 2) {
        P.Anim->ActionIndex = P.Action;
        P.Anim->GroundSpeed = 0.0f;
        return;
    }
    FVector2D Goal = P.Route[P.RouteIndex % P.Route.Num()];
    FVector2D Delta = Goal - P.XY;
    double Dist = Delta.Size();
    if (Dist < 0.3) {
        P.RouteIndex = (P.RouteIndex + 1) % P.Route.Num();
        P.Anim->ActionIndex = P.Action;
        P.Anim->GroundSpeed = 0.0f;
        return;
    }
    double Speed = P.Action == 2 ? 2.7 : 1.4;
    double Travel = FMath::Min(Dist, Speed * Dt);
    FVector2D NextXY = P.XY + (Delta / Dist) * Travel;
    double TargetYaw = FMath::Atan2(Delta.Y, Delta.X);
    double Change = FMath::Atan2(FMath::Sin(TargetYaw - P.Yaw), FMath::Cos(TargetYaw - P.Yaw));
    double MaxTurn = FMath::DegreesToRadians(260.0) * Dt;
    double NextYaw = P.Yaw + FMath::Clamp(Change, -MaxTurn, MaxTurn);
    double NextZ = P.Z;
    if (!SidewalkSupport(W, NextXY, NextYaw, false, NextZ) || FMath::Abs(NextZ - P.Z) > 0.25 ||
        !PersonClearance(W, P.XY, P.Z, P.Actor.Get(), &NextXY, false, NextYaw)) {
        P.Action = 3;
        P.PhaseRemaining = P.Rng.FRandRange(2.5f, 4.5f);
        P.Anim->ActionIndex = P.Action;
        P.Anim->GroundSpeed = 0.0f;
        return;
    }
    PlacePerson(W, P.Actor.Get(), NextXY, NextZ, NextYaw, true);
    FVector ActualM = LocalCmToWorldM(W, P.Actor->GetActorLocation());
    FVector2D ActualXY(ActualM.X, ActualM.Y);
    double ActualSpeed = FVector2D::Distance(ActualXY, P.XY) / FMath::Max(Dt, 1e-4);
    if (FVector2D::Distance(ActualXY, NextXY) > 0.02) {
        P.Action = 3;
        P.PhaseRemaining = P.Rng.FRandRange(2.5f, 4.5f);
    }
    P.XY = ActualXY;
    P.Z = ActualM.Z - CapsuleHalfHeightM - GroundClearanceM;
    P.Yaw = NextYaw;
    P.Anim->ActionIndex = P.Action;
    P.Anim->GroundSpeed = (float)(ActualSpeed * 100.0);
}

static void StepVehicle(UWorld* W, FVehicleRec& V, double Dt) {
    if (!V.Error.IsEmpty() || !V.Actor.IsValid() || V.InterceptState == TEXT("stopped")) return;
    const FPoly2D& Path = V.bUsingEscape ? V.EscapePoly : V.Loop;
    if (Path.TotalLen <= 1e-3) return;

    // Mixed behavior alternation
    if (V.Behavior == TEXT("mixed") && !V.bEscaping && V.InterceptState.IsEmpty()) {
        V.MixedTimer -= Dt;
        if (V.MixedTimer <= 0.0) {
            if (V.ActiveBehavior == TEXT("wrong_way")) {
                V.ActiveBehavior = TEXT("speeding");
                V.MixedTimer = V.Rng.FRandRange(18.0f, 30.0f);
            } else {
                V.ActiveBehavior = TEXT("wrong_way");
                V.MixedTimer = V.Rng.FRandRange(4.0f, 7.0f);
            }
        }
    }

    double TargetSpeed = V.SpeedingKmh / 3.6;
    if (V.bEscaping && V.bHasEscapeSpeedLimit) {
        TargetSpeed = FMath::Min(TargetSpeed, V.EscapeSpeedLimitKmh / 3.6);
    }
    if (V.InterceptState == TEXT("braking")) {
        TargetSpeed = 0.0;
    } else {
        TargetSpeed = Path.CurveSpeedLimit(V.Progress, V.Speed, V.LatAccel, TargetSpeed);
    }

    double DesiredOffset = (V.ActiveBehavior == TEXT("wrong_way") && !V.bEscaping && V.InterceptState.IsEmpty()) ? -V.WrongWayOffsetM : 0.0;
    double OffsetDelta = FMath::Clamp(DesiredOffset - V.Offset, -2.2 * Dt, 2.2 * Dt);
    V.Offset += OffsetDelta;

    if (V.Speed < TargetSpeed) {
        V.Speed = FMath::Min(TargetSpeed, V.Speed + V.Accel * Dt);
    } else {
        V.Speed = FMath::Max(TargetSpeed, V.Speed - V.Braking * Dt);
    }

    if (V.InterceptState == TEXT("braking") && V.Speed <= 0.05) {
        V.Speed = 0.0;
        V.InterceptState = TEXT("stopped");
        return;
    }

    V.Progress += V.Speed * Dt;
    if (Path.bClosed && Path.TotalLen > 1e-3) {
        V.Progress = FMath::Fmod(V.Progress, Path.TotalLen);
        if (V.Progress < 0.0) V.Progress += Path.TotalLen;
    } else if (!Path.bClosed && V.Progress >= Path.TotalLen - 2.0) {
        V.Progress = 0.0;
    }

    FVector2D NextXY;
    double NextYaw = V.Yaw;
    Path.Sample(V.Progress, V.Offset, NextXY, NextYaw);
    double NextZ = V.Z;
    if (TraceGroundDown(W, NextXY.X, NextXY.Y, NextZ)) {
        if (FMath::Abs(NextZ - V.Z) <= 1.5) V.Z = NextZ;
    }
    V.XY = NextXY;
    V.Yaw = NextYaw;

    FVector Loc = WorldToLocalCm(W, V.XY.X, V.XY.Y, V.Z + V.LiftM);
    FRotator Rot(0.f, (float)FMath::RadiansToDegrees(V.Yaw), 0.f);
    V.Actor->SetActorLocationAndRotation(Loc, Rot, false, nullptr, ETeleportType::TeleportPhysics);
}

static void FollowObserver(UWorld* W) {
    if (!ObserverCam.IsValid() || ObserverTargetId.IsEmpty()) return;
    AActor* TargetActor = nullptr;
    AActor* WeaponActor = nullptr;
    FString Kind;
    if (FVehicleRec* V = Vehicles.Find(ObserverTargetId)) {
        if (V->Actor.IsValid()) { TargetActor = V->Actor.Get(); Kind = TEXT("vehicle"); }
    } else if (FPersonRec* P = People.Find(ObserverTargetId)) {
        if (P->Actor.IsValid()) { TargetActor = P->Actor.Get(); WeaponActor = P->Weapon.Get(); Kind = P->Kind; }
    }
    if (!TargetActor) { StopObserverCamera(); return; }

    FVector P = TargetActor->GetActorLocation();
    double Yaw = FMath::DegreesToRadians(TargetActor->GetActorRotation().Yaw);
    FVector Focus;
    TArray<FVector> Positions;
    if (Kind == TEXT("armed_person")) {
        Focus = FVector(P.X, P.Y, P.Z + 20.f);
        if (WeaponActor && IsValid(WeaponActor)) {
            FVector Hand = WeaponActor->GetActorLocation();
            Focus = Focus * 0.7f + Hand * 0.3f;
        }
        const float Fronts[3] = {300.f, 330.f, 300.f};
        const float Rights[3] = {170.f, 0.f, -170.f};
        for (int32 i = 0; i < 3; ++i) {
            Positions.Add(FVector(P.X + (float)(FMath::Cos(Yaw) * Fronts[i] - FMath::Sin(Yaw) * Rights[i]),
                                  P.Y + (float)(FMath::Sin(Yaw) * Fronts[i] + FMath::Cos(Yaw) * Rights[i]),
                                  P.Z + 55.f));
        }
    } else {
        float Back = Kind == TEXT("vehicle") ? 900.f : 450.f;
        float Height = Kind == TEXT("vehicle") ? 470.f : 240.f;
        Focus = FVector(P.X, P.Y, P.Z + (Kind == TEXT("vehicle") ? 50.f : 0.f));
        Positions.Add(FVector(P.X - (float)(FMath::Cos(Yaw) * Back),
                              P.Y - (float)(FMath::Sin(Yaw) * Back),
                              P.Z + Height));
    }

    FVector BestLoc = Positions[0];
    double BestClear = -1.0;
    FCollisionQueryParams Params(SCENE_QUERY_STAT(CityBridgeObs), false);
    Params.AddIgnoredActor(TargetActor);
    Params.AddIgnoredActor(ObserverCam.Get());
    FCollisionObjectQueryParams ObjParams(ECC_WorldStatic);
    for (const FVector& Cand : Positions) {
        FHitResult H;
        if (!W->LineTraceSingleByObjectType(H, Focus, Cand, ObjParams, Params)) {
            BestLoc = Cand;
            break;
        }
        double Clear = FVector::DistSquared(H.ImpactPoint, Focus);
        if (Clear > BestClear) {
            BestClear = Clear;
            BestLoc = H.ImpactPoint + H.ImpactNormal * 35.f;
        }
    }
    FRotator Rot = UKismetMathLibrary::FindLookAtRotation(BestLoc, Focus);
    ObserverCam->SetActorLocationAndRotation(BestLoc, Rot, false, nullptr, ETeleportType::TeleportPhysics);
}

static bool OnCoreTick(float /*Delta*/) {
    if (!ActiveWorld.IsValid()) {
        StopObserverCamera();
        StopPursuitCamera();
        Vehicles.Empty();
        People.Empty();
        return true;
    }
    UWorld* W = ActiveWorld.Get();
    EnsureWorld(W);

    double NowWall = FPlatformTime::Seconds();
    if (ObserverCam.IsValid()) {
        if (NowWall > ObserverLease) StopObserverCamera();
        else FollowObserver(W);
    }
    if (PursuitCam.IsValid() && NowWall > PursuitLease) {
        StopPursuitCamera();
    }

    double NowSim = W->GetTimeSeconds();
    double Elapsed = FMath::Max(0.0, NowSim - LastSimTime);
    LastSimTime = NowSim;
    if (Elapsed > 0.0 && (Vehicles.Num() > 0 || People.Num() > 0)) {
        Accumulator += FMath::Min(Elapsed, 0.5);
        int32 Steps = FMath::Min(30, (int32)(Accumulator * 60.0 + 1e-7));
        for (int32 s = 0; s < Steps; ++s) {
            for (auto& Pair : Vehicles) StepVehicle(W, Pair.Value, 1.0 / 60.0);
            for (auto& Pair : People) StepPerson(W, Pair.Value, 1.0 / 60.0);
            Accumulator -= 1.0 / 60.0;
        }
        for (auto& Pair : People) {
            if (Pair.Value.Error.IsEmpty() && !Pair.Value.bExternal) UpdateWeaponTransform(Pair.Value);
        }
    }
    return true;
}

static void EnsureTicker() {
    if (!TickerHandle.IsValid()) {
        TickerHandle = FTicker::GetCoreTicker().AddTicker(FTickerDelegate::CreateStatic(&OnCoreTick));
    }
}

static bool EnsureObserver(UWorld* W, const FString& TargetId) {
    ObserverLease = FPlatformTime::Seconds() + 5.0;
    FString Kind;
    if (Vehicles.Contains(TargetId) && Vehicles[TargetId].Actor.IsValid()) Kind = TEXT("vehicle");
    else if (People.Contains(TargetId) && People[TargetId].Actor.IsValid()) Kind = People[TargetId].Kind;
    else { StopObserverCamera(); return false; }

    if (!ObserverCam.IsValid() || !ObserverCap.IsValid() || !ObserverRT) {
        StopObserverCamera();
        FActorSpawnParameters Sp;
        Sp.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
        ASceneCapture2D* Cam = W->SpawnActor<ASceneCapture2D>(ASceneCapture2D::StaticClass(), FVector::ZeroVector, FRotator::ZeroRotator, Sp);
        if (!Cam) return false;
        USceneCaptureComponent2D* Cap = Cam->GetCaptureComponent2D();
        UTextureRenderTarget2D* RT = NewObject<UTextureRenderTarget2D>(W);
        RT->AddToRoot();
        RT->RenderTargetFormat = RTF_RGBA8;
        RT->InitAutoFormat(ObserverWidth, ObserverHeight);
        RT->UpdateResourceImmediate(true);
        Cap->TextureTarget = RT;
        Cap->CaptureSource = ESceneCaptureSource::SCS_FinalColorLDR;
        Cap->bCaptureEveryFrame = false;
        Cap->bCaptureOnMovement = false;
        Cap->bAlwaysPersistRenderingState = true;
        Cap->FOVAngle = 70.0f;
        ObserverCam = Cam;
        ObserverCap = Cap;
        ObserverRT = RT;
    }
    ObserverCap->FOVAngle = (Kind == TEXT("armed_person")) ? 55.0f : 70.0f;
    ObserverTargetId = TargetId;
    FollowObserver(W);
    ObserverError.Empty();
    EnsureTicker();
    return true;
}

static bool EnsurePursuitCam(UWorld* W, const FString& Sess) {
    PursuitLease = FPlatformTime::Seconds() + 10.0;
    if (PursuitSession != Sess || !PursuitCam.IsValid() || !PursuitCap.IsValid() || !PursuitRT) {
        StopPursuitCamera();
        FActorSpawnParameters Sp;
        Sp.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
        ASceneCapture2D* Cam = W->SpawnActor<ASceneCapture2D>(ASceneCapture2D::StaticClass(), FVector::ZeroVector, FRotator::ZeroRotator, Sp);
        if (!Cam) return false;
        USceneCaptureComponent2D* Cap = Cam->GetCaptureComponent2D();
        UTextureRenderTarget2D* RT = NewObject<UTextureRenderTarget2D>(W);
        RT->AddToRoot();
        RT->RenderTargetFormat = RTF_RGBA8;
        RT->InitAutoFormat(PursuitWidth, PursuitHeight);
        RT->UpdateResourceImmediate(true);
        Cap->TextureTarget = RT;
        Cap->CaptureSource = ESceneCaptureSource::SCS_FinalColorLDR;
        Cap->bCaptureEveryFrame = false;
        Cap->bCaptureOnMovement = false;
        Cap->bAlwaysPersistRenderingState = true;
        Cap->FOVAngle = PursuitFov;
        HideCityTrees(W, Cap);
        PursuitCam = Cam;
        PursuitCap = Cap;
        PursuitRT = RT;
        PursuitSession = Sess;
        EnsureTicker();
    }
    return true;
}

// JSON helpers
static TArray<TSharedPtr<FJsonValue>> Vec3Json(double X, double Y, double Z) {
    TArray<TSharedPtr<FJsonValue>> Arr;
    Arr.Add(MakeShared<FJsonValueNumber>(X));
    Arr.Add(MakeShared<FJsonValueNumber>(Y));
    Arr.Add(MakeShared<FJsonValueNumber>(Z));
    return Arr;
}

static TArray<TSharedPtr<FJsonValue>> Vec2Json(double X, double Y) {
    TArray<TSharedPtr<FJsonValue>> Arr;
    Arr.Add(MakeShared<FJsonValueNumber>(X));
    Arr.Add(MakeShared<FJsonValueNumber>(Y));
    return Arr;
}

static bool GetPlayerStartAnchor(UWorld* W, FVector& OutAnchorM, double& OutScale) {
    APlayerStart* Start = nullptr;
    int32 Count = 0;
    for (TActorIterator<APlayerStart> It(W); It; ++It) { Start = *It; ++Count; }
    if (Count != 1 || !Start) return false;
    OutAnchorM = LocalCmToWorldM(W, Start->GetActorLocation());
    OutScale = W->GetWorldSettings()->WorldToMeters / 100.0;
    return OutScale > 0.0;
}

static FString NextUniqueId(UWorld* W, const FString& Prefix) {
    TSet<FString> Used = ReservedNames;
    for (auto& Pair : Vehicles) Used.Add(Pair.Key);
    for (auto& Pair : PendingVehicles) Used.Add(Pair.Key);
    for (auto& Pair : People) Used.Add(Pair.Key);
    for (auto& Pair : PendingPeople) Used.Add(Pair.Key);
    for (TActorIterator<AActor> It(W); It; ++It) {
        Used.Add(It->GetName());
        for (const FName& T : It->Tags) Used.Add(T.ToString());
    }
    int32 MaxNum = 0;
    FString Pfx = Prefix + TEXT("_");
    for (const FString& N : Used) {
        if (N.StartsWith(Pfx)) {
            FString Rest = N.Mid(Pfx.Len());
            if (Rest.IsNumeric()) MaxNum = FMath::Max(MaxNum, FCString::Atoi(*Rest));
        }
    }
    int32 Num = MaxNum + 1;
    while (true) {
        FString Cand = FString::Printf(TEXT("%s_%02d"), *Prefix, Num);
        bool bExists = Used.Contains(Cand) || FindObject<UObject>(W->PersistentLevel, *Cand) != nullptr
            || FindObject<UObject>(W->PersistentLevel, *(Cand + TEXT("_weapon"))) != nullptr;
        if (!bExists) {
            ReservedNames.Add(Cand);
            return Cand;
        }
        ++Num;
    }
}

static TSharedPtr<FJsonObject> VehicleSnapshotJson(const FVehicleRec& V) {
    TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
    Obj->SetStringField(TEXT("vehicle_id"), V.Id);
    Obj->SetStringField(TEXT("behavior"), V.Behavior);
    Obj->SetStringField(TEXT("active_behavior"), V.ActiveBehavior);
    if (V.InterceptState.IsEmpty()) Obj->SetField(TEXT("intercept_state"), MakeShared<FJsonValueNull>());
    else Obj->SetStringField(TEXT("intercept_state"), V.InterceptState);
    Obj->SetArrayField(TEXT("position_m"), Vec3Json(V.XY.X, V.XY.Y, V.Z));
    Obj->SetNumberField(TEXT("speed_m_s"), V.Speed);
    Obj->SetNumberField(TEXT("progress_m"), V.Progress);
    Obj->SetNumberField(TEXT("route_length_m"), V.Loop.TotalLen);
    Obj->SetStringField(TEXT("guard"), V.Guard);
    if (V.Error.IsEmpty()) Obj->SetField(TEXT("error"), MakeShared<FJsonValueNull>());
    else Obj->SetStringField(TEXT("error"), V.Error);
    return Obj;
}

static bool MeasureRoadPatch(UWorld* W, const FCollisionQueryParams& Params, int32 Kx, int32 Ky, int32 Kz, const FVector& Pt, const FVector& Norm, const FVector& CamM, FRoadPatch& Out) {
    double X0 = Kx * RoadCellM, Y0 = Ky * RoadCellM;
    const double Fracs[3] = {0.01, 0.5, 0.99};
    FVector StartCm = WorldToLocalCm(W, CamM.X, CamM.Y, CamM.Z);
    for (int32 ix = 0; ix < 3; ++ix) {
        for (int32 iy = 0; iy < 3; ++iy) {
            double X = X0 + Fracs[ix] * RoadCellM;
            double Y = Y0 + Fracs[iy] * RoadCellM;
            double Z = Pt.Z - (Norm.X * (X - Pt.X) + Norm.Y * (Y - Pt.Y)) / FMath::Max((double)Norm.Z, 1e-4);
            FVector TargetCm = WorldToLocalCm(W, X, Y, Z);
            FVector Dir = (TargetCm - StartCm).GetSafeNormal();
            FVector EndCm = TargetCm + Dir * 50.0f;
            FVector HitPt, HitNorm;
            if (!TraceRoad(W, Params, StartCm, EndCm, HitPt, HitNorm)) return false;
            if (FVector::DistSquared(HitPt, FVector((float)X, (float)Y, (float)Z)) > 0.05f * 0.05f) return false;
            if (FVector::DotProduct(Norm, HitNorm) < 0.999f) return false;
        }
    }
    Out.bValid = true;
    Out.Kx = Kx; Out.Ky = Ky; Out.Kz = Kz;
    Out.PointM = Pt;
    Out.Normal = Norm;
    Out.Bounds[0] = X0 + 0.04; Out.Bounds[1] = Y0 + 0.04;
    Out.Bounds[2] = X0 + RoadCellM - 0.04; Out.Bounds[3] = Y0 + RoadCellM - 0.04;
    return true;
}

static bool ProjectCorners(const TArray<FVector>& Corners, const FVector& CamPos, const FRotator& CamRot, double OutBox[4]) {
    double Yaw = FMath::DegreesToRadians(CamRot.Yaw), Pitch = FMath::DegreesToRadians(CamRot.Pitch);
    double CY = FMath::Cos(Yaw), SY = FMath::Sin(Yaw), CP = FMath::Cos(Pitch), SP = FMath::Sin(Pitch);
    double Focal = 0.5 / FMath::Tan(FMath::DegreesToRadians(PursuitFov) * 0.5);
    double Aspect = (double)PursuitWidth / (double)PursuitHeight;
    double MinX = 1e9, MinY = 1e9, MaxX = -1e9, MaxY = -1e9;
    int32 Count = 0;
    for (const FVector& P : Corners) {
        double X = P.X - CamPos.X, Y = P.Y - CamPos.Y, Z = P.Z - CamPos.Z;
        double Depth = (X * CY + Y * SY) * CP + Z * SP;
        if (Depth <= 1.0) continue;
        double Right = -X * SY + Y * CY;
        double Up = -(X * CY + Y * SY) * SP + Z * CP;
        double U = 0.5 + Focal * Right / Depth;
        double V = 0.5 - Focal * Up / Depth * Aspect;
        MinX = FMath::Min(MinX, U); MinY = FMath::Min(MinY, V);
        MaxX = FMath::Max(MaxX, U); MaxY = FMath::Max(MaxY, V);
        ++Count;
    }
    if (Count == 0) return false;
    OutBox[0] = FMath::Max(0.0, MinX); OutBox[1] = FMath::Max(0.0, MinY);
    OutBox[2] = FMath::Min(1.0, MaxX); OutBox[3] = FMath::Min(1.0, MaxY);
    return OutBox[2] > OutBox[0] && OutBox[3] > OutBox[1];
}

static TSharedPtr<FJsonObject> HandleRequest(UWorld* W, const TSharedPtr<FJsonObject>& Req, FString& OutError) {
    EnsureWorld(W);
    FString Op = Req->GetStringField(TEXT("operation"));

    // 1. Static ground raycast (vision_pipeline.locate_target)
    if (Op == TEXT("trace_static")) {
        const TArray<TSharedPtr<FJsonValue>>& SA = Req->GetArrayField(TEXT("start_cm"));
        const TArray<TSharedPtr<FJsonValue>>& EA = Req->GetArrayField(TEXT("end_cm"));
        FVector Start((float)(SA[0]->AsNumber() - W->OriginLocation.X),
                      (float)(SA[1]->AsNumber() - W->OriginLocation.Y),
                      (float)(SA[2]->AsNumber() - W->OriginLocation.Z));
        FVector End((float)(EA[0]->AsNumber() - W->OriginLocation.X),
                    (float)(EA[1]->AsNumber() - W->OriginLocation.Y),
                    (float)(EA[2]->AsNumber() - W->OriginLocation.Z));
        FHitResult H;
        FCollisionQueryParams P(SCENE_QUERY_STAT(CityBridgeLocate), false);
        TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
        if (W->LineTraceSingleByObjectType(H, Start, End, FCollisionObjectQueryParams(ECC_WorldStatic), P)) {
            FVector M = LocalCmToWorldM(W, H.ImpactPoint);
            Res->SetArrayField(TEXT("target_position"), Vec3Json(M.X, M.Y, M.Z));
        } else {
            Res->SetField(TEXT("target_position"), MakeShared<FJsonValueNull>());
        }
        return Res;
    }

    // 2. Traffic pipeline: fusion_context / clock / project
    if (Op == TEXT("traffic_fusion_context") || Op == TEXT("traffic_clock")) {
        TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
        Res->SetNumberField(TEXT("simulation_time_s"), W->GetTimeSeconds());
        TArray<TSharedPtr<FJsonValue>> TArr;
        for (auto& Pair : Vehicles) {
            const FVehicleRec& V = Pair.Value;
            if (!V.Actor.IsValid()) continue;
            TSharedPtr<FJsonObject> TObj = MakeShared<FJsonObject>();
            TObj->SetStringField(TEXT("id"), V.Id);
            TObj->SetStringField(TEXT("zone_id"), V.ZoneId);
            TArray<TSharedPtr<FJsonValue>> RPts;
            for (const FVector2D& Pt : V.Loop.Pts) RPts.Add(MakeShared<FJsonValueArray>(Vec2Json(Pt.X, Pt.Y)));
            TObj->SetArrayField(TEXT("route"), RPts);
            TArr.Add(MakeShared<FJsonValueObject>(TObj));
        }
        Res->SetArrayField(TEXT("targets"), TArr);
        if (Op == TEXT("traffic_clock")) {
            int64 Ns = (int64)std::chrono::duration_cast<std::chrono::nanoseconds>(
                std::chrono::system_clock::now().time_since_epoch()).count();
            Res->SetStringField(TEXT("wall_time_ns"), FString::Printf(TEXT("%lld"), Ns));
            Res->SetNumberField(TEXT("frame_delta_s"), W->GetDeltaSeconds());
            Res->SetNumberField(TEXT("dilation"), UGameplayStatics::GetGlobalTimeDilation(W));
        }
        return Res;
    }

    if (Op == TEXT("traffic_project")) {
        FCollisionQueryParams Params(SCENE_QUERY_STAT(CityBridgeProj), true);
        Params.bReturnFaceIndex = true;
        for (TActorIterator<APawn> It(W); It; ++It) Params.AddIgnoredActor(*It);
        const TArray<TSharedPtr<FJsonValue>>& Rays = Req->GetArrayField(TEXT("rays"));
        int32 Radius = Req->HasField(TEXT("prefetch_cells")) ? (int32)Req->GetNumberField(TEXT("prefetch_cells")) : 3;
        TArray<TSharedPtr<FJsonValue>> PointsArr;
        TMap<FString, FRoadPatch> OutSurfaces;
        bool bPrefetched = false;

        for (const auto& RayVal : Rays) {
            const TArray<TSharedPtr<FJsonValue>>& Pair = RayVal->AsArray();
            const TArray<TSharedPtr<FJsonValue>>& PosA = Pair[0]->AsArray();
            const TArray<TSharedPtr<FJsonValue>>& DirA = Pair[1]->AsArray();
            FVector CamM((float)PosA[0]->AsNumber(), (float)PosA[1]->AsNumber(), (float)PosA[2]->AsNumber());
            FVector Start = WorldToLocalCm(W, CamM.X, CamM.Y, CamM.Z);
            FVector End = Start + FVector((float)DirA[0]->AsNumber(), (float)DirA[1]->AsNumber(), (float)DirA[2]->AsNumber()) * 200000.f;
            FVector HitPt, HitNorm;
            if (TraceRoad(W, Params, Start, End, HitPt, HitNorm)) {
                PointsArr.Add(MakeShared<FJsonValueArray>(Vec3Json(HitPt.X, HitPt.Y, HitPt.Z)));
                int32 Kx = FMath::FloorToInt(HitPt.X / (float)RoadCellM);
                int32 Ky = FMath::FloorToInt(HitPt.Y / (float)RoadCellM);
                int32 Kz = FMath::RoundToInt(HitPt.Z);
                TArray<FIntVector> Cells;
                Cells.Add(FIntVector(Kx, Ky, Kz));
                if (!bPrefetched) {
                    for (int32 dx = -Radius; dx <= Radius; ++dx)
                        for (int32 dy = -Radius; dy <= Radius; ++dy)
                            if (dx != 0 || dy != 0) Cells.Add(FIntVector(Kx + dx, Ky + dy, Kz));
                    bPrefetched = true;
                }
                int32 Vx = FMath::RoundToInt(CamM.X * 2.f), Vy = FMath::RoundToInt(CamM.Y * 2.f), Vz = FMath::RoundToInt(CamM.Z * 2.f);
                for (const FIntVector& C : Cells) {
                    FString VKey = FString::Printf(TEXT("%d,%d,%d|%d,%d,%d"), C.X, C.Y, C.Z, Vx, Vy, Vz);
                    FRoadPatch* Cached = RoadSurfaces.Find(VKey);
                    if (!Cached) {
                        FRoadPatch Measured;
                        bool bOk = MeasureRoadPatch(W, Params, C.X, C.Y, C.Z, HitPt, HitNorm, CamM, Measured);
                        if (bOk || (C.X == Kx && C.Y == Ky && C.Z == Kz)) {
                            Cached = &RoadSurfaces.Add(VKey, Measured);
                        }
                    }
                    if (Cached && Cached->bValid) {
                        FString CKey = FString::Printf(TEXT("%d,%d,%d"), C.X, C.Y, C.Z);
                        OutSurfaces.Add(CKey, *Cached);
                    }
                }
            } else {
                PointsArr.Add(MakeShared<FJsonValueNull>());
            }
        }
        TArray<TSharedPtr<FJsonValue>> SurfArr;
        for (const auto& Pair : OutSurfaces) {
            const FRoadPatch& S = Pair.Value;
            TSharedPtr<FJsonObject> SO = MakeShared<FJsonObject>();
            SO->SetArrayField(TEXT("key"), Vec3Json(S.Kx, S.Ky, S.Kz));
            SO->SetArrayField(TEXT("point_m"), Vec3Json(S.PointM.X, S.PointM.Y, S.PointM.Z));
            SO->SetArrayField(TEXT("normal"), Vec3Json(S.Normal.X, S.Normal.Y, S.Normal.Z));
            TArray<TSharedPtr<FJsonValue>> B;
            for (int32 i = 0; i < 4; ++i) B.Add(MakeShared<FJsonValueNumber>(S.Bounds[i]));
            SO->SetArrayField(TEXT("bounds_m"), B);
            SurfArr.Add(MakeShared<FJsonValueObject>(SO));
        }
        TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
        Res->SetArrayField(TEXT("points"), PointsArr);
        Res->SetArrayField(TEXT("surfaces"), SurfArr);
        return Res;
    }

    // 3. People snapshot (people_state.py)
    if (Op == TEXT("people_snapshot")) {
        FString PersonId = Req->HasField(TEXT("person_id")) && !Req->TryGetField(TEXT("person_id"))->IsNull() ? Req->GetStringField(TEXT("person_id")) : FString();
        FString Kind = Req->HasField(TEXT("kind")) && !Req->TryGetField(TEXT("kind"))->IsNull() ? Req->GetStringField(TEXT("kind")) : FString();
        FString ZoneId = Req->HasField(TEXT("zone_id")) && !Req->TryGetField(TEXT("zone_id"))->IsNull() ? Req->GetStringField(TEXT("zone_id")) : FString();

        if (!Kind.IsEmpty()) {
            FString* Demo = DemoTargets.Find(ZoneId + TEXT("|") + Kind);
            if (!Demo) {
                OutError = FString::Printf(TEXT("街区%s尚未登记%s演示目标，请先生成对应人物"), *ZoneId, *Kind);
                return nullptr;
            }
            PersonId = *Demo;
        }

        TArray<TSharedPtr<FJsonValue>> OutArr;
        auto AppendChar = [&](ACharacter* C, const FString& Id, const FString& ZId) {
            if (!IsValid(C)) return;
            FVector L = C->GetActorLocation();
            float Half = C->GetCapsuleComponent() ? C->GetCapsuleComponent()->GetScaledCapsuleHalfHeight() : 88.f;
            FVector M((L.X + W->OriginLocation.X) / 100.f, (L.Y + W->OriginLocation.Y) / 100.f, (L.Z + W->OriginLocation.Z - Half) / 100.f);
            TSharedPtr<FJsonObject> PO = MakeShared<FJsonObject>();
            PO->SetStringField(TEXT("person_id"), Id);
            if (ZId.IsEmpty()) PO->SetField(TEXT("zone_id"), MakeShared<FJsonValueNull>());
            else PO->SetStringField(TEXT("zone_id"), ZId);
            PO->SetStringField(TEXT("kind"), Id.StartsWith(TEXT("armed_person_")) ? TEXT("armed_person") : TEXT("patient"));
            PO->SetArrayField(TEXT("position_m"), Vec3Json(M.X, M.Y, M.Z));
            OutArr.Add(MakeShared<FJsonValueObject>(PO));
        };

        if (!PersonId.IsEmpty()) {
            if (FPersonRec* P = People.Find(PersonId)) {
                if (P->Actor.IsValid()) AppendChar(P->Actor.Get(), P->Id, P->ZoneId);
            } else {
                for (TActorIterator<ACharacter> It(W); It; ++It) {
                    if (It->GetName() == PersonId || It->ActorHasTag(FName(*PersonId))) {
                        AppendChar(*It, PersonId, FString());
                        break;
                    }
                }
            }
        } else {
            TSet<FString> Emitted;
            for (auto& Pair : People) {
                if (Pair.Value.Actor.IsValid()) {
                    AppendChar(Pair.Value.Actor.Get(), Pair.Value.Id, Pair.Value.ZoneId);
                    Emitted.Add(Pair.Value.Id);
                }
            }
            for (TActorIterator<ACharacter> It(W); It; ++It) {
                FString Name = It->GetName();
                if ((Name.StartsWith(TEXT("armed_person_")) || Name.StartsWith(TEXT("patient_"))) && !Emitted.Contains(Name)) {
                    AppendChar(*It, Name, FString());
                }
            }
        }
        if (!Kind.IsEmpty() && OutArr.Num() == 0) {
            OutError = FString::Printf(TEXT("演示人物%s已不存在，请重新生成"), *PersonId);
            return nullptr;
        }
        TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
        Res->SetArrayField(TEXT("people"), OutArr);
        return Res;
    }

    // 4. Person spawn / finish / release / external
    if (Op == TEXT("person_prepare")) {
        FString Kind = Req->GetStringField(TEXT("kind"));
        if (Kind != TEXT("armed_person") && Kind != TEXT("patient")) { OutError = TEXT("不支持的人物类型"); return nullptr; }
        const TArray<TSharedPtr<FJsonValue>>& Cands = Req->GetArrayField(TEXT("candidates"));
        if (Cands.Num() == 0) { OutError = TEXT("没有候选人行道落点"); return nullptr; }
        FString ZoneId = Cands[0]->AsObject()->GetStringField(TEXT("zone_id"));

        for (auto& Pair : People) {
            if (Pair.Value.ZoneId == ZoneId && Pair.Value.Kind == Kind && Pair.Value.Actor.IsValid()) {
                OutError = Pair.Value.ZoneName + (Kind == TEXT("patient") ? TEXT("已有病人，请先移除原目标") : TEXT("已有持刀人员，请先移除原目标"));
                return nullptr;
            }
        }
        for (auto& Pair : PendingPeople) {
            if (Pair.Value.ZoneId == ZoneId && Pair.Value.Kind == Kind && Pair.Value.Actor.IsValid()) {
                OutError = Pair.Value.ZoneName + (Kind == TEXT("patient") ? TEXT("已有病人，请先移除原目标") : TEXT("已有持刀人员，请先移除原目标"));
                return nullptr;
            }
        }

        USkeletalMesh* Skel = LoadObject<USkeletalMesh>(nullptr, TEXT("/Game/Carla/Static/Pedestrian/Male/SK_Male.SK_Male"));
        UClass* AnimCls = LoadObject<UClass>(nullptr, TEXT("/Game/CityNPC/AbnormalPeople/ABP_CityAbnormalPeople.ABP_CityAbnormalPeople_C"));
        UAnimSequence* Collapse = LoadObject<UAnimSequence>(nullptr, TEXT("/Game/CityNPC/AbnormalPeople/Animations/AS_PatientCollapse.AS_PatientCollapse"));
        if (!Skel || !AnimCls || !Collapse) { OutError = TEXT("当前工程缺少异常人物模型或动画素材"); return nullptr; }
        if (Kind == TEXT("armed_person") && !LoadObject<UStaticMesh>(nullptr, TEXT("/Game/CityNPC/AbnormalPeople/Props/SM_Knife.SM_Knife"))) {
            OutError = TEXT("当前工程缺少刀具素材");
            return nullptr;
        }

        FVector AnchorM; double Scale = 1.0;
        if (!GetPlayerStartAnchor(W, AnchorM, Scale)) { OutError = TEXT("无法唯一确定 AirSim 坐标参考点"); return nullptr; }

        FString Name = NextUniqueId(W, Kind);
        bool bPatient = (Kind == TEXT("patient"));

        for (const auto& CV : Cands) {
            TSharedPtr<FJsonObject> CO = CV->AsObject();
            const auto& XYA = CO->GetArrayField(TEXT("xy"));
            FVector2D XY(XYA[0]->AsNumber(), XYA[1]->AsNumber());
            double Yaw = CO->GetNumberField(TEXT("yaw"));

            bool bTooClose = false;
            for (auto& Pair : People) {
                const FPersonRec& N = Pair.Value;
                if (N.ZoneId != ZoneId || !N.Actor.IsValid()) continue;
                if (FVector2D::Distance(XY, N.XY) < PersonSeparationM) { bTooClose = true; break; }
                if (bPatient && !N.bExternal && N.Route.Num() > 1 && RouteDist2D(XY, N.Route) < PersonSeparationM) { bTooClose = true; break; }
            }
            if (bTooClose) continue;

            double Z = 0.0;
            if (!SidewalkSupport(W, XY, Yaw, bPatient, Z)) continue;
            if (!PersonClearance(W, XY, Z, nullptr, nullptr, bPatient, Yaw)) continue;

            TArray<FVector2D> SafeRoute;
            if (!bPatient) {
                double TotalLeg = 0.0;
                TArray<TArray<FVector2D>> SafeLegs;
                const TArray<TSharedPtr<FJsonValue>>* LegsPtr = nullptr;
                if (CO->TryGetArrayField(TEXT("patrol_legs"), LegsPtr)) {
                    for (const auto& LegVal : *LegsPtr) {
                        const auto& LegArr = LegVal->AsArray();
                        TArray<FVector2D> Usable;
                        Usable.Add(XY);
                        double CurZ = Z;
                        for (int32 i = 1; i < LegArr.Num(); ++i) {
                            const auto& PA = LegArr[i]->AsArray();
                            FVector2D Pt(PA[0]->AsNumber(), PA[1]->AsNumber());
                            FVector2D Prev = Usable.Last();
                            double Seg = FVector2D::Distance(Pt, Prev);
                            if (Seg < 0.001) continue;
                            double SYaw = FMath::Atan2(Pt.Y - Prev.Y, Pt.X - Prev.X);
                            double NZ = 0.0;
                            if (!SidewalkSupport(W, Pt, SYaw, false, NZ) || FMath::Abs(NZ - CurZ) > 0.25 ||
                                !PersonClearance(W, Prev, CurZ, nullptr, &Pt, false, SYaw)) break;
                            Usable.Add(Pt);
                            TotalLeg += Seg;
                            CurZ = NZ;
                        }
                        SafeLegs.Add(Usable);
                    }
                }
                if (TotalLeg < 4.0) continue;
                for (const auto& Leg : SafeLegs) {
                    for (int32 i = 0; i < Leg.Num(); ++i)
                        if (SafeRoute.Num() == 0 || FVector2D::Distance(SafeRoute.Last(), Leg[i]) > 0.001) SafeRoute.Add(Leg[i]);
                    for (int32 i = Leg.Num() - 2; i >= 0; --i)
                        if (SafeRoute.Num() == 0 || FVector2D::Distance(SafeRoute.Last(), Leg[i]) > 0.001) SafeRoute.Add(Leg[i]);
                }
                bool bRouteClose = false;
                for (auto& Pair : People) {
                    if (Pair.Value.ZoneId == ZoneId && Pair.Value.Actor.IsValid() && RouteDist2D(Pair.Value.XY, SafeRoute) < PersonSeparationM) {
                        bRouteClose = true; break;
                    }
                }
                if (bRouteClose) continue;
            }

            FActorSpawnParameters Sp;
            Sp.Name = FName(*Name);
            Sp.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
            FVector SpawnLoc = WorldToLocalCm(W, XY.X, XY.Y, Z + CapsuleHalfHeightM + GroundClearanceM);
            FRotator SpawnRot(0.f, (float)FMath::RadiansToDegrees(Yaw), 0.f);
            ACharacter* Char = W->SpawnActor<ACharacter>(ACharacter::StaticClass(), SpawnLoc, SpawnRot, Sp);
            if (!Char) continue;

            Char->SetActorTickEnabled(true);
            Char->GetCapsuleComponent()->SetCapsuleSize(30.f, 88.f, true);
            Char->GetCapsuleComponent()->SetCollisionProfileName(TEXT("Pawn"));
            if (UCharacterMovementComponent* Mov = Char->GetCharacterMovement()) Mov->DisableMovement();
            USkeletalMeshComponent* Mesh = Char->GetMesh();
            Mesh->SetSkeletalMesh(Skel, true);
            Mesh->SetRelativeLocation(FVector(0.f, 0.f, -85.49f));
            Mesh->SetRelativeRotation(FRotator(0.f, -90.f, 0.f));
            Mesh->bReceivesDecals = false;
            Mesh->SetCollisionEnabled(ECollisionEnabled::NoCollision);
            Mesh->VisibilityBasedAnimTickOption = EVisibilityBasedAnimTickOption::AlwaysTickPoseAndRefreshBones;
            Mesh->bEnableUpdateRateOptimizations = false;
            Mesh->SetForcedLOD(1);
            Mesh->SetAnimInstanceClass(AnimCls);
            UCityAbnormalPeopleAnimInstance* Anim = Cast<UCityAbnormalPeopleAnimInstance>(Mesh->GetAnimInstance());
            if (!Anim) { Char->Destroy(); OutError = TEXT("异常人物动画蓝图未能初始化"); return nullptr; }
            Anim->ActionIndex = bPatient ? 4 : 0;
            Anim->GroundSpeed = 0.f;
            Anim->KnifeArmWeight = bPatient ? 0.f : 1.f;

            Char->Tags.Empty();
            Char->Tags.Add(FName(*Name));
            Char->Tags.Add(FName(TEXT("CityScriptAbnormalPerson")));

            FPersonRec Rec;
            Rec.Id = Name; Rec.Kind = Kind;
            Rec.ZoneId = ZoneId; Rec.ZoneName = CO->GetStringField(TEXT("zone_name"));
            Rec.Actor = Char; Rec.Anim = Anim;
            Rec.Route = SafeRoute; Rec.XY = XY; Rec.Z = Z; Rec.Yaw = Yaw;
            Rec.Action = bPatient ? 4 : 0;
            Rec.CollapseLength = Collapse->GetPlayLength();
            Rec.Rng.Initialize((int32)(FPlatformTime::Cycles() & 0x7fffffff));
            PendingPeople.Add(Name, Rec);

            TSharedPtr<FJsonObject> Pos = MakeShared<FJsonObject>();
            Pos->SetNumberField(TEXT("x_val"), (XY.X - AnchorM.X) / Scale);
            Pos->SetNumberField(TEXT("y_val"), (XY.Y - AnchorM.Y) / Scale);
            Pos->SetNumberField(TEXT("z_val"), (AnchorM.Z - Z - CapsuleHalfHeightM - GroundClearanceM) / Scale);
            TSharedPtr<FJsonObject> Ori = MakeShared<FJsonObject>();
            Ori->SetNumberField(TEXT("w_val"), 1.0); Ori->SetNumberField(TEXT("x_val"), 0.0);
            Ori->SetNumberField(TEXT("y_val"), 0.0); Ori->SetNumberField(TEXT("z_val"), 0.0);
            TSharedPtr<FJsonObject> Pose = MakeShared<FJsonObject>();
            Pose->SetObjectField(TEXT("position"), Pos);
            Pose->SetObjectField(TEXT("orientation"), Ori);
            TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
            Res->SetStringField(TEXT("person_id"), Name);
            Res->SetObjectField(TEXT("weapon_pose"), Pose);
            return Res;
        }
        OutError = TEXT("没有满足人员间距、地面平整和净空要求的人行道落点，请调整位置后重试");
        return nullptr;
    }

    if (Op == TEXT("person_release")) {
        FString Name = Req->GetStringField(TEXT("person_id"));
        FPersonRec Rec;
        bool bFound = PendingPeople.RemoveAndCopyValue(Name, Rec) || People.RemoveAndCopyValue(Name, Rec);
        if (bFound) {
            FString DKey = Rec.ZoneId + TEXT("|") + Rec.Kind;
            if (DemoTargets.FindRef(DKey) == Name) DemoTargets.Remove(DKey);
            if (Rec.Weapon.IsValid()) Rec.Weapon->Destroy();
            if (Rec.Actor.IsValid()) Rec.Actor->Destroy();
        }
        return MakeShared<FJsonObject>();
    }

    if (Op == TEXT("person_finish")) {
        FString Name = Req->GetStringField(TEXT("person_id"));
        FPersonRec Rec;
        if (!PendingPeople.RemoveAndCopyValue(Name, Rec)) { OutError = TEXT("无效的人物生成请求"); return nullptr; }
        if (Rec.Kind == TEXT("armed_person")) {
            FString WName = Req->GetStringField(TEXT("weapon_name"));
            AActor* WActor = nullptr;
            for (TActorIterator<AActor> It(W); It; ++It) if (It->GetName() == WName) { WActor = *It; break; }
            if (!WActor) { OutError = TEXT("未找到本次创建的刀具对象"); return nullptr; }
            WActor->SetActorEnableCollision(false);
            if (auto* SMC = WActor->FindComponentByClass<UStaticMeshComponent>()) SMC->SetMobility(EComponentMobility::Movable);
            Rec.Weapon = WActor;
            UpdateWeaponTransform(Rec);
        }
        DemoTargets.Add(Rec.ZoneId + TEXT("|") + Rec.Kind, Name);
        People.Add(Name, Rec);
        EnsureTicker();
        TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
        Res->SetStringField(TEXT("person_id"), Name);
        return Res;
    }

    if (Op == TEXT("person_external")) {
        FString Name = Req->GetStringField(TEXT("person_id"));
        bool bEn = Req->GetBoolField(TEXT("enabled"));
        if (FPersonRec* P = People.Find(Name)) {
            if (!bEn && P->Actor.IsValid()) {
                FVector M = LocalCmToWorldM(W, P->Actor->GetActorLocation());
                float Half = P->Actor->GetCapsuleComponent() ? P->Actor->GetCapsuleComponent()->GetScaledCapsuleHalfHeight() / 100.f : (float)CapsuleHalfHeightM;
                P->XY = FVector2D(M.X, M.Y);
                P->Z = M.Z - Half - GroundClearanceM;
                P->Yaw = FMath::DegreesToRadians(P->Actor->GetActorRotation().Yaw);
                if (P->Route.Num() > 0) {
                    int32 BestI = 0; double BestD = 1e9;
                    for (int32 i = 0; i < P->Route.Num(); ++i) {
                        double D = FVector2D::Distance(P->Route[i], P->XY);
                        if (D < BestD) { BestD = D; BestI = i; }
                    }
                    P->RouteIndex = BestI;
                }
                P->Action = 0; P->PhaseRemaining = 3.0;
            }
            P->bExternal = bEn;
        }
        TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
        Res->SetBoolField(TEXT("ok"), true);
        return Res;
    }

    // 5. Vehicle API: api_setup / prepare / attach / release / behavior / inspect / observe / intercept / escape / escape_speed
    if (Op == TEXT("vehicle_api_setup")) {
        return MakeShared<FJsonObject>();
    }

    if (Op == TEXT("vehicle_prepare")) {
        TSharedPtr<FJsonObject> RouteObj = Req->GetObjectField(TEXT("route"));
        TSharedPtr<FJsonObject> SetObj = Req->GetObjectField(TEXT("settings"));
        FString ZoneId = RouteObj->GetStringField(TEXT("zone_id"));
        FString ZoneName = RouteObj->GetStringField(TEXT("zone_name"));
        for (auto& Pair : Vehicles) {
            if (Pair.Value.ZoneId == ZoneId && Pair.Value.Actor.IsValid()) {
                OutError = ZoneName + TEXT("已有异常车辆，请先移除原目标");
                return nullptr;
            }
        }
        UStaticMesh* CarMesh = LoadObject<UStaticMesh>(nullptr, TEXT("/Game/Carla/Static/Car/4Wheeled/Toyota_Prius/Vh_Car_ToyotaPrius_NOrig.Vh_Car_ToyotaPrius_NOrig"));
        if (!CarMesh) { OutError = TEXT("当前工程缺少异常车使用的 Toyota Prius 模型"); return nullptr; }
        FBox Box = CarMesh->GetBoundingBox();
        double Lift = FMath::Max(0.0, -(double)Box.Min.Z / 100.0) + 0.015;

        TArray<FVector2D> Pts;
        for (const auto& PV : RouteObj->GetArrayField(TEXT("points"))) {
            const auto& PA = PV->AsArray();
            Pts.Add(FVector2D(PA[0]->AsNumber(), PA[1]->AsNumber()));
        }
        if (Pts.Num() < 2) { OutError = TEXT("路线点数不足"); return nullptr; }
        FPoly2D Loop;
        Loop.Build(Pts, true);
        FVector2D SpawnXY; double SpawnYaw = 0.0;
        Loop.Sample(0.0, 0.0, SpawnXY, SpawnYaw);
        double Z = 0.0;
        if (!TraceGroundDown(W, SpawnXY.X, SpawnXY.Y, Z)) {
            OutError = TEXT("出生点未找到支持车身的机动车路面；请确认地图地块已加载");
            return nullptr;
        }
        FVector AnchorM; double Scale = 1.0;
        if (!GetPlayerStartAnchor(W, AnchorM, Scale)) { OutError = TEXT("无法唯一确定 AirSim PlayerStart 坐标参考点"); return nullptr; }

        FString Name = NextUniqueId(W, TEXT("abnormal_vehicle"));
        FPendingVehicle PV;
        PV.Id = Name; PV.ZoneId = ZoneId; PV.ZoneName = ZoneName; PV.Tile = RouteObj->GetStringField(TEXT("tile"));
        PV.Route = Pts; PV.LiftM = Lift; PV.Z = Z;
        if (SetObj.IsValid()) {
            PV.SpeedingKmh = SetObj->GetNumberField(TEXT("speeding_speed_kmh"));
            PV.WrongWayOffsetM = SetObj->GetNumberField(TEXT("wrong_way_offset_m"));
            PV.Accel = SetObj->GetNumberField(TEXT("acceleration_m_s2"));
            PV.Braking = SetObj->GetNumberField(TEXT("braking_m_s2"));
            PV.LatAccel = SetObj->GetNumberField(TEXT("lateral_acceleration_m_s2"));
        }
        PendingVehicles.Add(Name, PV);

        TSharedPtr<FJsonObject> Pos = MakeShared<FJsonObject>();
        Pos->SetNumberField(TEXT("x_val"), (SpawnXY.X - AnchorM.X) / Scale);
        Pos->SetNumberField(TEXT("y_val"), (SpawnXY.Y - AnchorM.Y) / Scale);
        Pos->SetNumberField(TEXT("z_val"), (AnchorM.Z - Z - Lift) / Scale);
        TSharedPtr<FJsonObject> Ori = MakeShared<FJsonObject>();
        Ori->SetNumberField(TEXT("w_val"), FMath::Cos(SpawnYaw * 0.5));
        Ori->SetNumberField(TEXT("x_val"), 0.0);
        Ori->SetNumberField(TEXT("y_val"), 0.0);
        Ori->SetNumberField(TEXT("z_val"), FMath::Sin(SpawnYaw * 0.5));
        TSharedPtr<FJsonObject> Pose = MakeShared<FJsonObject>();
        Pose->SetObjectField(TEXT("position"), Pos);
        Pose->SetObjectField(TEXT("orientation"), Ori);
        TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
        Res->SetStringField(TEXT("vehicle_id"), Name);
        Res->SetObjectField(TEXT("pose"), Pose);
        return Res;
    }

    if (Op == TEXT("vehicle_release")) {
        FString Name = Req->GetStringField(TEXT("vehicle_id"));
        PendingVehicles.Remove(Name);
        Vehicles.Remove(Name);
        return MakeShared<FJsonObject>();
    }

    if (Op == TEXT("vehicle_attach")) {
        FString Name = Req->GetStringField(TEXT("vehicle_id"));
        FPendingVehicle PV;
        if (!PendingVehicles.RemoveAndCopyValue(Name, PV)) { OutError = TEXT("未找到待绑定车辆 ") + Name; return nullptr; }
        AActor* Car = nullptr;
        for (TActorIterator<AActor> It(W); It; ++It) if (It->GetName() == Name) { Car = *It; break; }
        if (!Car) { OutError = TEXT("AirSim 未生成预期的车辆对象 ") + Name; return nullptr; }
        if (auto* SMC = Car->FindComponentByClass<UStaticMeshComponent>()) {
            SMC->SetSimulatePhysics(false);
            SMC->SetMobility(EComponentMobility::Movable);
        }
        Car->SetActorEnableCollision(false);
        Car->Tags.AddUnique(FName(*Name));
        Car->Tags.AddUnique(FName(TEXT("CityScriptAbnormalVehicle")));

        FVehicleRec V;
        V.Id = Name; V.Actor = Car; V.ZoneId = PV.ZoneId; V.ZoneName = PV.ZoneName; V.Tile = PV.Tile;
        V.RawRoute = PV.Route;
        V.Loop.Build(PV.Route, true);
        V.SpeedingKmh = PV.SpeedingKmh; V.WrongWayOffsetM = PV.WrongWayOffsetM;
        V.Accel = PV.Accel; V.Braking = PV.Braking; V.LatAccel = PV.LatAccel; V.LiftM = PV.LiftM;
        V.Z = PV.Z;
        V.Loop.Sample(0.0, 0.0, V.XY, V.Yaw);
        V.Rng.Initialize((int32)(FPlatformTime::Cycles() & 0x7fffffff));
        Vehicles.Add(Name, V);
        EnsureTicker();
        return VehicleSnapshotJson(V);
    }

    if (Op == TEXT("vehicle_behavior") || Op == TEXT("vehicle_inspect") || Op == TEXT("vehicle_observe") ||
        Op == TEXT("vehicle_intercept") || Op == TEXT("vehicle_escape") || Op == TEXT("vehicle_escape_speed")) {
        FString Name = Req->GetStringField(TEXT("vehicle_id"));
        FVehicleRec* V = Vehicles.Find(Name);
        if (!V || !V->Actor.IsValid()) { OutError = TEXT("当前仿真中没有由本接口管理的车辆 ") + Name; return nullptr; }
        if (Op == TEXT("vehicle_inspect")) return VehicleSnapshotJson(*V);
        if (Op == TEXT("vehicle_observe")) {
            FVector M = LocalCmToWorldM(W, V->Actor->GetActorLocation());
            double Heading = FMath::DegreesToRadians(V->Actor->GetActorRotation().Yaw);
            TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
            Res->SetArrayField(TEXT("position_m"), Vec3Json(M.X, M.Y, M.Z));
            Res->SetArrayField(TEXT("velocity_m_s"), Vec2Json(V->Speed * FMath::Cos(Heading), V->Speed * FMath::Sin(Heading)));
            Res->SetNumberField(TEXT("heading_rad"), Heading);
            Res->SetNumberField(TEXT("simulation_time_s"), W->GetTimeSeconds());
            if (V->Error.IsEmpty()) Res->SetField(TEXT("error"), MakeShared<FJsonValueNull>());
            else Res->SetStringField(TEXT("error"), V->Error);
            return Res;
        }
        if ((Op == TEXT("vehicle_behavior") || Op == TEXT("vehicle_escape")) && V->InterceptState == TEXT("braking")) {
            OutError = TEXT("车辆正在减速停车，请等待截停完成");
            return nullptr;
        }
        if (Op == TEXT("vehicle_behavior")) {
            FString Beh = Req->GetStringField(TEXT("behavior"));
            V->Behavior = Beh;
            V->ActiveBehavior = (Beh == TEXT("wrong_way")) ? TEXT("wrong_way") : TEXT("speeding");
            V->MixedTimer = V->Rng.FRandRange(18.0f, 30.0f);
            if (V->InterceptState == TEXT("stopped")) V->InterceptState.Empty();
            return VehicleSnapshotJson(*V);
        }
        if (Op == TEXT("vehicle_intercept")) {
            if (V->InterceptState.IsEmpty()) V->InterceptState = TEXT("braking");
            return VehicleSnapshotJson(*V);
        }
        if (Op == TEXT("vehicle_escape")) {
            if (V->bEscaping) { OutError = TEXT("该车辆已启动逃逸"); return nullptr; }
            V->bEscaping = true;
            V->ActiveBehavior = TEXT("speeding");
            if (V->InterceptState == TEXT("stopped")) V->InterceptState.Empty();
            const TArray<TSharedPtr<FJsonValue>>* EPts = nullptr;
            if (Req->TryGetArrayField(TEXT("escape_points"), EPts) && EPts->Num() >= 2) {
                TArray<FVector2D> Pts;
                Pts.Add(V->XY);
                for (const auto& PV : *EPts) {
                    const auto& PA = PV->AsArray();
                    Pts.Add(FVector2D(PA[0]->AsNumber(), PA[1]->AsNumber()));
                }
                V->EscapePoly.Build(Pts, false);
                V->bUsingEscape = true;
                V->Progress = 0.0;
                V->Offset = 0.0;
            }
            return VehicleSnapshotJson(*V);
        }
        if (Op == TEXT("vehicle_escape_speed")) {
            TSharedPtr<FJsonValue> Lim = Req->TryGetField(TEXT("limit_kmh"));
            if (!Lim.IsValid() || Lim->IsNull()) {
                V->bHasEscapeSpeedLimit = false;
            } else {
                double Kmh = Lim->AsNumber();
                if (Kmh <= 0.0) { OutError = TEXT("逃逸限速需要为正数"); return nullptr; }
                if (!V->bEscaping) { OutError = TEXT("车辆尚未进入逃逸"); return nullptr; }
                V->bHasEscapeSpeedLimit = true;
                V->EscapeSpeedLimitKmh = Kmh;
            }
            return VehicleSnapshotJson(*V);
        }
    }

    // 6. Observer web bridge (unreal_bridge.py): observer_state / observer_frame / observer_remove_info
    if (Op == TEXT("observer_remove_info")) {
        FString Name = Req->GetStringField(TEXT("target_id"));
        TArray<TSharedPtr<FJsonValue>> Ids;
        if (FVehicleRec* V = Vehicles.Find(Name)) {
            if (V->Actor.IsValid()) Ids.Add(MakeShared<FJsonValueString>(V->Actor->GetName()));
            if (ObserverTargetId == Name) StopObserverCamera();
        } else if (FPersonRec* P = People.Find(Name)) {
            if (P->Kind == TEXT("armed_person") && P->Weapon.IsValid()) Ids.Add(MakeShared<FJsonValueString>(P->Weapon->GetName()));
            if (P->Actor.IsValid()) Ids.Add(MakeShared<FJsonValueString>(P->Actor->GetName()));
            if (ObserverTargetId == Name) StopObserverCamera();
        }
        TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
        Res->SetArrayField(TEXT("object_ids"), Ids);
        return Res;
    }

    if (Op == TEXT("observer_frame")) {
        FString TargetId = Req->GetStringField(TEXT("target_id"));
        FString Dir = Req->GetStringField(TEXT("directory"));
        if (!EnsureObserver(W, TargetId) || !ObserverCap.IsValid() || !ObserverRT) {
            OutError = TEXT("当前目标已不存在");
            return nullptr;
        }
        ObserverCap->CaptureScene();
        FString Filename = FGuid::NewGuid().ToString(EGuidFormats::Digits) + TEXT(".png");
        if (!ExportRTToPng(ObserverRT, FPaths::Combine(Dir, Filename))) {
            OutError = TEXT("观察镜头渲染导出失败");
            return nullptr;
        }
        TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
        Res->SetStringField(TEXT("filename"), Filename);
        Res->SetStringField(TEXT("session"), SessionId);
        return Res;
    }

    if (Op == TEXT("observer_state")) {
        bool bWatch = Req->HasField(TEXT("watch")) && Req->GetBoolField(TEXT("watch"));
        if (bWatch) {
            FString Tid = Req->HasField(TEXT("target_id")) && !Req->TryGetField(TEXT("target_id"))->IsNull() ? Req->GetStringField(TEXT("target_id")) : FString();
            if (!Tid.IsEmpty()) EnsureObserver(W, Tid);
        }
        TArray<TSharedPtr<FJsonValue>> Records;
        for (auto& Pair : Vehicles) {
            const FVehicleRec& V = Pair.Value;
            if (!V.Actor.IsValid()) continue;
            FVector M = LocalCmToWorldM(W, V.Actor->GetActorLocation());
            TSharedPtr<FJsonObject> R = MakeShared<FJsonObject>();
            R->SetStringField(TEXT("id"), V.Id);
            R->SetStringField(TEXT("kind"), TEXT("vehicle"));
            R->SetArrayField(TEXT("position_m"), Vec3Json(M.X, M.Y, M.Z));
            R->SetNumberField(TEXT("yaw_rad"), FMath::DegreesToRadians(V.Actor->GetActorRotation().Yaw));
            if (V.Error.IsEmpty()) R->SetField(TEXT("error"), MakeShared<FJsonValueNull>());
            else R->SetStringField(TEXT("error"), V.Error);
            R->SetStringField(TEXT("zone_id"), V.ZoneId);
            R->SetStringField(TEXT("zone_name"), V.ZoneName);
            R->SetStringField(TEXT("behavior"), V.Behavior);
            R->SetStringField(TEXT("active_behavior"), V.ActiveBehavior);
            R->SetNumberField(TEXT("speed_m_s"), V.Speed);
            if (V.InterceptState.IsEmpty()) R->SetField(TEXT("intercept_state"), MakeShared<FJsonValueNull>());
            else R->SetStringField(TEXT("intercept_state"), V.InterceptState);
            Records.Add(MakeShared<FJsonValueObject>(R));
        }
        for (auto& Pair : People) {
            const FPersonRec& P = Pair.Value;
            if (!P.Actor.IsValid()) continue;
            FVector M = LocalCmToWorldM(W, P.Actor->GetActorLocation());
            TSharedPtr<FJsonObject> R = MakeShared<FJsonObject>();
            R->SetStringField(TEXT("id"), P.Id);
            R->SetStringField(TEXT("kind"), P.Kind);
            R->SetArrayField(TEXT("position_m"), Vec3Json(M.X, M.Y, M.Z));
            R->SetNumberField(TEXT("yaw_rad"), FMath::DegreesToRadians(P.Actor->GetActorRotation().Yaw));
            if (P.Error.IsEmpty()) R->SetField(TEXT("error"), MakeShared<FJsonValueNull>());
            else R->SetStringField(TEXT("error"), P.Error);
            R->SetStringField(TEXT("zone_id"), P.ZoneId);
            R->SetStringField(TEXT("zone_name"), P.ZoneName);
            int32 Act = (P.bExternal && P.Anim.IsValid()) ? P.Anim->ActionIndex : P.Action;
            R->SetNumberField(TEXT("action"), Act);
            Records.Add(MakeShared<FJsonValueObject>(R));
        }
        TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
        Res->SetBoolField(TEXT("connected"), true);
        Res->SetArrayField(TEXT("targets"), Records);
        Res->SetStringField(TEXT("session"), SessionId);
        if (ObserverError.IsEmpty()) Res->SetField(TEXT("camera_error"), MakeShared<FJsonValueNull>());
        else Res->SetStringField(TEXT("camera_error"), ObserverError);
        return Res;
    }

    // 7. Pursuit camera (pursuit_camera.py): pursuit_close / pursuit_sample
    if (Op == TEXT("pursuit_close")) {
        FString Sess = Req->GetStringField(TEXT("session"));
        if (PursuitSession == Sess) StopPursuitCamera();
        return MakeShared<FJsonObject>();
    }

    if (Op == TEXT("pursuit_sample")) {
        FString Vid = Req->GetStringField(TEXT("vehicle_id"));
        FVehicleRec* V = Vehicles.Find(Vid);
        if (!V || !V->Actor.IsValid()) { OutError = TEXT("仿真中找不到正在追踪的异常车辆"); return nullptr; }
        if (!V->Error.IsEmpty()) { OutError = TEXT("车辆仿真已停止：") + V->Error; return nullptr; }
        AActor* Car = V->Actor.Get();
        FVector Loc = Car->GetActorLocation();
        double Heading = FMath::DegreesToRadians(Car->GetActorRotation().Yaw);
        FVector M = LocalCmToWorldM(W, Loc);

        TSharedPtr<FJsonObject> TargetObj = MakeShared<FJsonObject>();
        TargetObj->SetArrayField(TEXT("position_m"), Vec3Json(M.X, M.Y, M.Z));
        TargetObj->SetArrayField(TEXT("velocity_m_s"), Vec2Json(V->Speed * FMath::Cos(Heading), V->Speed * FMath::Sin(Heading)));
        if (V->InterceptState.IsEmpty()) TargetObj->SetField(TEXT("intercept_state"), MakeShared<FJsonValueNull>());
        else TargetObj->SetStringField(TEXT("intercept_state"), V->InterceptState);
        TargetObj->SetBoolField(TEXT("escaping"), V->bEscaping);
        TargetObj->SetNumberField(TEXT("heading_rad"), Heading);
        TargetObj->SetNumberField(TEXT("last_seen_s"), W->GetTimeSeconds());
        TargetObj->SetStringField(TEXT("source"), TEXT("ue_global_position"));

        TSharedPtr<FJsonObject> Res = MakeShared<FJsonObject>();
        Res->SetObjectField(TEXT("target"), TargetObj);
        Res->SetField(TEXT("camera"), MakeShared<FJsonValueNull>());
        Res->SetBoolField(TEXT("visible"), false);

        const TArray<TSharedPtr<FJsonValue>>& Views = Req->GetArrayField(TEXT("views"));
        if (Views.Num() == 0) return Res;

        UStaticMeshComponent* SMC = Car->FindComponentByClass<UStaticMeshComponent>();
        FVector LoB(-200.f, -90.f, 0.f), HiB(200.f, 90.f, 150.f);
        if (SMC) SMC->GetLocalBounds(LoB, HiB);
        FTransform Xf = SMC ? SMC->GetComponentTransform() : Car->GetActorTransform();
        TArray<FVector> Corners;
        for (int32 ix = 0; ix < 2; ++ix)
            for (int32 iy = 0; iy < 2; ++iy)
                for (int32 iz = 0; iz < 2; ++iz)
                    Corners.Add(Xf.TransformPosition(FVector(ix ? HiB.X : LoB.X, iy ? HiB.Y : LoB.Y, iz ? HiB.Z : LoB.Z)));
        FVector Center = Xf.TransformPosition((LoB + HiB) * 0.5f);
        FVector Focus(Center.X + (float)(FMath::Cos(Heading) * 400.0), Center.Y + (float)(FMath::Sin(Heading) * 400.0), Center.Z);

        TMap<FString, APawn*> Pawns;
        for (TActorIterator<APawn> It(W); It; ++It) Pawns.Add(It->GetName(), *It);

        TSet<FString> ReadySet;
        for (const auto& RV : Req->GetArrayField(TEXT("ready"))) ReadySet.Add(RV->AsString());
        FString CaptureName = (Req->HasField(TEXT("capture_camera")) && !Req->TryGetField(TEXT("capture_camera"))->IsNull())
            ? Req->GetStringField(TEXT("capture_camera")) : FString();

        FCollisionQueryParams LosParams(SCENE_QUERY_STAT(CityBridgePursuitLos), false);
        LosParams.AddIgnoredActor(Car);
        for (const auto& VV : Views) if (APawn** Found = Pawns.Find(VV->AsString())) LosParams.AddIgnoredActor(*Found);
        FCollisionObjectQueryParams LosObj;
        LosObj.AddObjectTypesToQuery(ECC_WorldStatic);
        LosObj.AddObjectTypesToQuery(ECC_WorldDynamic);
        LosObj.AddObjectTypesToQuery(ECC_Pawn);

        struct FViewRes { FVector Pose; FRotator Rot; bool bBox = false; double Box[4] = {0,0,0,0}; };
        TMap<FString, FViewRes> ViewMap;
        TArray<FString> ViewNames;
        for (const auto& VV : Views) {
            FString DN = VV->AsString();
            ViewNames.Add(DN);
            APawn** Found = Pawns.Find(DN);
            if (!Found || !IsValid(*Found)) continue;
            FVector DP = (*Found)->GetActorLocation();
            FViewRes VR;
            VR.Pose = FVector(DP.X, DP.Y, DP.Z - 70.f);
            VR.Rot = UKismetMathLibrary::FindLookAtRotation(VR.Pose, Focus);
            if (ReadySet.Contains(DN) || DN == CaptureName) {
                if (ProjectCorners(Corners, VR.Pose, VR.Rot, VR.Box)) {
                    FHitResult H;
                    if (!W->LineTraceSingleByObjectType(H, VR.Pose, Center, LosObj, LosParams)) VR.bBox = true;
                }
            }
            ViewMap.Add(DN, VR);
        }

        FString Selected = Req->HasField(TEXT("camera")) && !Req->TryGetField(TEXT("camera"))->IsNull() ? Req->GetStringField(TEXT("camera")) : FString();
        if (!ViewMap.Contains(Selected) && ViewNames.Num() > 0) Selected = ViewNames[0];
        bool bAllowSwitch = Req->HasField(TEXT("allow_switch")) && Req->GetBoolField(TEXT("allow_switch"));
        if ((!ReadySet.Contains(Selected) || !ViewMap.Contains(Selected) || !ViewMap[Selected].bBox) && bAllowSwitch) {
            for (const FString& Cand : ViewNames) {
                if (ReadySet.Contains(Cand) && ViewMap.Contains(Cand) && ViewMap[Cand].bBox) { Selected = Cand; break; }
            }
        }
        Res->SetStringField(TEXT("camera"), Selected);
        Res->SetBoolField(TEXT("visible"), ReadySet.Contains(Selected) && ViewMap.Contains(Selected) && ViewMap[Selected].bBox);

        if (!CaptureName.IsEmpty() && ViewMap.Contains(CaptureName)) {
            const FViewRes& VR = ViewMap[CaptureName];
            FString Sess = Req->GetStringField(TEXT("session"));
            FString Dir = Req->GetStringField(TEXT("directory"));
            if (EnsurePursuitCam(W, Sess) && PursuitCam.IsValid() && PursuitCap.IsValid() && PursuitRT) {
                PursuitCam->SetActorLocationAndRotation(VR.Pose, VR.Rot, false, nullptr, ETeleportType::TeleportPhysics);
                PursuitCap->CaptureScene();
                ExportRTToPng(PursuitRT, FPaths::Combine(Dir, TEXT("pursuit.png")));
                TSharedPtr<FJsonObject> FrameObj = MakeShared<FJsonObject>();
                FrameObj->SetStringField(TEXT("camera"), CaptureName);
                if (VR.bBox) {
                    TArray<TSharedPtr<FJsonValue>> BA;
                    for (int32 i = 0; i < 4; ++i) BA.Add(MakeShared<FJsonValueNumber>(VR.Box[i]));
                    FrameObj->SetArrayField(TEXT("bbox"), BA);
                } else {
                    FrameObj->SetField(TEXT("bbox"), MakeShared<FJsonValueNull>());
                }
                FrameObj->SetBoolField(TEXT("visible"), VR.bBox);
                Res->SetObjectField(TEXT("frame"), FrameObj);
            }
        }
        return Res;
    }

    OutError = TEXT("未知的城市运行时操作：") + Op;
    return nullptr;
}

static void Dispatch(const TArray<FString>& Args, UWorld* World) {
    if (!World || Args.Num() != 1 || Args[0].Len() != 32) return;
    for (TCHAR Ch : Args[0]) if (!FChar::IsHexDigit(Ch)) return;
    FString Dir = FPaths::ProjectSavedDir() / TEXT("Planner");
    FString ReqPath = Dir / (Args[0] + TEXT(".req.json"));
    FString ResPath = Dir / (Args[0] + TEXT(".res.json"));

    TSharedPtr<FJsonObject> Envelope = MakeShared<FJsonObject>();
    FString Text;
    TSharedPtr<FJsonObject> ReqObj;
    if (!FFileHelper::LoadFileToString(Text, *ReqPath)) {
        Envelope->SetBoolField(TEXT("ok"), false);
        Envelope->SetStringField(TEXT("error"), TEXT("无法读取请求文件"));
    } else {
        TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(Text);
        if (!FJsonSerializer::Deserialize(Reader, ReqObj) || !ReqObj.IsValid()) {
            Envelope->SetBoolField(TEXT("ok"), false);
            Envelope->SetStringField(TEXT("error"), TEXT("请求 JSON 格式无效"));
        } else {
            FString Err;
            TSharedPtr<FJsonObject> Result = HandleRequest(World, ReqObj, Err);
            if (!Err.IsEmpty() || !Result.IsValid()) {
                Envelope->SetBoolField(TEXT("ok"), false);
                Envelope->SetStringField(TEXT("error"), Err.IsEmpty() ? TEXT("操作执行失败") : Err);
            } else {
                Envelope->SetBoolField(TEXT("ok"), true);
                Envelope->SetObjectField(TEXT("result"), Result);
            }
        }
    }

    FString OutStr;
    TSharedRef<TJsonWriter<>> Writer = TJsonWriterFactory<>::Create(&OutStr);
    FJsonSerializer::Serialize(Envelope.ToSharedRef(), Writer);
    IFileManager::Get().MakeDirectory(*Dir, true);
    FString Tmp = ResPath + TEXT(".tmp");
    if (FFileHelper::SaveStringToFile(OutStr, *Tmp, FFileHelper::EEncodingOptions::ForceUTF8WithoutBOM)) {
        IFileManager::Get().Move(*ResPath, *Tmp);
    }
}

static FAutoConsoleCommandWithWorldAndArgs CityCommand(
    TEXT("planner.city"),
    TEXT("Native packaged City runtime bridge"),
    FConsoleCommandWithWorldAndArgsDelegate::CreateStatic(&Dispatch));

} // namespace CityRuntimeBridge
