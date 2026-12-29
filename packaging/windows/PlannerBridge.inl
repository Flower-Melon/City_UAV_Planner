#include "EngineUtils.h"
#include "GameFramework/PlayerStart.h"
#include "GameFramework/WorldSettings.h"
#include "Components/ChildActorComponent.h"
#include "Components/SceneCaptureComponent2D.h"
#include "Components/StaticMeshComponent.h"
#include "Engine/StaticMesh.h"
#include "Particles/Emitter.h"
#include "Particles/ParticleSystem.h"
#include "Particles/ParticleSystemComponent.h"
#include "Misc/FileHelper.h"
#include "HAL/FileManager.h"
#include "HAL/IConsoleManager.h"

namespace DesktopBridge {
static TMap<FString,float> Grounds;
static int Serial=0;
static FString Fire(AEmitter* Actor){
    FVector P=Actor->GetActorLocation()/100;
    FString Name=Actor->GetName();
    FString Kind=Name.Contains(TEXT("_fire_smoke_"))?TEXT("fire_smoke"):Name.Contains(TEXT("_smoke_"))?TEXT("smoke"):TEXT("fire");
    return FString::Printf(TEXT("%s %s %.4f %.4f %.4f\n"),*Name,*Kind,P.X,P.Y,-P.Z+(Kind==TEXT("smoke")?1.2f:0.f));
}
static FString Handle(const TArray<FString>& A,UWorld* W){
    const FString& Op=A[1];
    if(Op==TEXT("anchor")){
        for(TActorIterator<APlayerStart> It(W);It;++It){
            FVector P=(It->GetActorLocation()+FVector(W->OriginLocation))/100;
            return FString::Printf(TEXT("%s %.6f %.6f %.6f %.6f"),*It->GetName(),P.X,P.Y,P.Z,W->GetWorldSettings()->WorldToMeters/100.f);
        }
    }
    if(Op==TEXT("clear")){
        for(int i=2;i<A.Num();++i)Grounds.Remove(A[i]);
        return TEXT("ok");
    }
    if(Op==TEXT("ground") && A.Num()==7){
        const FString& Vehicle=A[5];
        if(Vehicle!=TEXT("-") && A[6]==TEXT("0") && Grounds.Contains(Vehicle))
            return FString::SanitizeFloat(Grounds[Vehicle]);
        FVector P=FVector(FCString::Atof(*A[2]),FCString::Atof(*A[3]),FCString::Atof(*A[4])+2)*100-FVector(W->OriginLocation);
        FCollisionQueryParams Q;
        for(TActorIterator<APawn> It(W);It;++It) Q.AddIgnoredActor(*It);
        FHitResult H;
        if(W->LineTraceSingleByChannel(H,P,P-FVector(0,0,200000),ECC_Visibility,Q)){
            float Z=(H.ImpactPoint.Z+W->OriginLocation.Z)/100.f;
            if(Vehicle!=TEXT("-"))Grounds.Add(Vehicle,Z);
            return FString::SanitizeFloat(Z);
        }
    }
    if(Op==TEXT("trees") && A.Num()==5){
        const bool Back=A[3]==TEXT("back");
        for(TActorIterator<APawn> It(W);It;++It){
            if(It->GetName()!=A[2])continue;
            TInlineComponentArray<UChildActorComponent*> Mounts(*It);
            for(auto M:Mounts){
                if(M->GetName()!=(Back?TEXT("BackCenterCamera"):TEXT("BottomCenterCamera"))||!M->GetChildActor())continue;
                TInlineComponentArray<USceneCaptureComponent2D*> Caps(M->GetChildActor());
                for(auto Cap:Caps){
                    if(Cap->GetName()!=TEXT("SceneCaptureComponent"))continue;
                    int Count=0;
                    for(TActorIterator<AActor> Obj(W);Obj;++Obj){
                        TInlineComponentArray<UStaticMeshComponent*> Parts(*Obj);
                        for(auto Part:Parts){
                            UStaticMesh* Mesh=Part->GetStaticMesh();
                            if(!Mesh||!Mesh->GetPathName().StartsWith(Back?TEXT("/Game/Procedural_Ecosystem/Meshes/Trees/"):TEXT("/Game/Carla/Static/Vegetation/Trees/")))continue;
                            if(Back && !(Mesh->GetName().StartsWith(TEXT("SM_pine_"))||Mesh->GetName().StartsWith(TEXT("SM_birch_"))))continue;
                            if(A[4]==TEXT("close"))Cap->HiddenComponents.Remove(Part);
                            else Cap->HiddenComponents.AddUnique(Part);
                            ++Count;
                        }
                    }
                    return FString::FromInt(Count);
                }
            }
        }
    }
    if(Op==TEXT("list")||Op==TEXT("remove")||Op==TEXT("camera")){
        FString Items=TEXT("items\n");
        for(TActorIterator<AEmitter> It(W);It;++It){
            FString Name=It->GetName();
            if(Name.StartsWith(TEXT("P_Fire"))||Name.StartsWith(TEXT("P_Smoke"))) It->SetActorHiddenInGame(true);
            if(!Name.StartsWith(TEXT("ForestFireEntity_")))continue;
            if(Op==TEXT("list"))Items+=Fire(*It);
            else if(A.Num()==3 && Name==A[2]){
                if(Op==TEXT("camera"))return Fire(*It);
                It->Destroy();return TEXT("yes");
            }
        }
        if(Op==TEXT("list"))return Items;
        if(Op==TEXT("remove"))return TEXT("no");
    }
    if(Op==TEXT("spawn") && A.Num()==6){
        const bool Smoke=A[2]==TEXT("smoke"), Both=A[2]==TEXT("fire_smoke");
        if(!Smoke&&!Both&&A[2]!=TEXT("fire"))return TEXT("ERROR kind");
        FString Asset=Smoke?TEXT("P_Smoke6"):Both?TEXT("P_fire_smoke"):TEXT("P_Fire8");
        UParticleSystem* PS=LoadObject<UParticleSystem>(nullptr,*FString::Printf(TEXT("/Game/SmokeFireVFX/particles/%s.%s"),*Asset,*Asset));
        if(!PS)return TEXT("ERROR particle");
        FVector P(FCString::Atof(*A[3])*100,FCString::Atof(*A[4])*100,-FCString::Atof(*A[5])*100);
        TArray<FHitResult> Hits;
        W->LineTraceMultiByObjectType(Hits,P+FVector(0,0,500),P-FVector(0,0,700),FCollisionObjectQueryParams(ECC_WorldStatic));
        for(auto& H:Hits)if(H.GetActor()&&H.GetActor()->GetClass()->GetName().Contains(TEXT("Landscape"))){P.Z=H.ImpactPoint.Z;break;}
        if(Smoke)P.Z+=120;
        FActorSpawnParameters Params;
        Params.SpawnCollisionHandlingOverride=ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
        Params.Name=FName(*FString::Printf(TEXT("ForestFireEntity_%s_%03d"),*A[2],++Serial));
        AEmitter* E=W->SpawnActor<AEmitter>(P,FRotator::ZeroRotator,Params);
        if(!E)return TEXT("ERROR emitter");
        auto C=E->GetParticleSystemComponent();
        C->SetMobility(EComponentMobility::Movable);
        C->SetTemplate(PS);
        C->SetBoundsScale(10.f);
        E->SetActorScale3D(Smoke?FVector(6,6,9):Both?FVector(6,6,18):FVector(12,12,18));
        E->SetActorEnableCollision(false);
        C->Activate(true);
        return Fire(E);
    }
    return TEXT("ERROR unavailable");
}
static void Dispatch(const TArray<FString>& Args,UWorld* World){
    if(!World||Args.Num()<2||Args[0].Len()!=32)return;
    for(TCHAR Ch:Args[0])if(!FChar::IsHexDigit(Ch))return;
    FString File=FPaths::ProjectSavedDir()/TEXT("Planner")/(Args[0]+TEXT(".txt"));
    IFileManager::Get().MakeDirectory(*FPaths::GetPath(File),true);
    if(FFileHelper::SaveStringToFile(Handle(Args,World),*(File+TEXT(".tmp")),FFileHelper::EEncodingOptions::ForceUTF8WithoutBOM))
        IFileManager::Get().Move(*File,*(File+TEXT(".tmp")));
}
static FAutoConsoleCommandWithWorldAndArgs Command(TEXT("planner.runtime"),TEXT("Desktop scene requests"),FConsoleCommandWithWorldAndArgsDelegate::CreateStatic(&Dispatch));
}
