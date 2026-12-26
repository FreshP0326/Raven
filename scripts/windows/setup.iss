[Setup]
#ifdef SignedBuild
SignTool=raven
SignedUninstaller=yes
#endif
AppId={{842AF160-3158-4C76-A0BF-6F5205452E92}
AppName=Raven
AppVersion={#Version}
AppPublisher=FreshP0326
VersionInfoVersion={#FileVersion}
VersionInfoProductTextVersion={#Version}
DefaultDirName={localappdata}\Programs\Raven
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
WizardStyle=modern
Compression=lzma2/fast
LZMANumBlockThreads=4
SolidCompression=yes
SetupIconFile={#Image}\Raven.ico
UninstallDisplayIcon={app}\Raven.ico
RestartApplications=no
CloseApplicationsFilter=Raven.exe,Vaultrax.exe,Eagle Web.exe,node.exe
ChangesAssociations=no

[Languages]
Name: "zh"; MessagesFile: "{#LanguageFile}"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[Files]
Source: "{#Image}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs; Excludes: ".pnpm\*,.bin\*,.v8-cache\*,*.map,*.d.ts,better-sqlite3\deps\*,ag-psd\dist-es\*,ag-psd\src\*"

[InstallDelete]
Type: files; Name: "{app}\Eagle Web.exe"
Type: files; Name: "{app}\Eagle Web.ico"
Type: files; Name: "{autoprograms}\Eagle Web.lnk"
Type: files; Name: "{autodesktop}\Eagle Web.lnk"
Type: files; Name: "{app}\Vaultrax.exe"
Type: files; Name: "{app}\Vaultrax.ico"
Type: files; Name: "{autoprograms}\Vaultrax.lnk"
Type: files; Name: "{autodesktop}\Vaultrax.lnk"

[Icons]
Name: "{autoprograms}\Raven"; Filename: "{app}\Raven.exe"; IconFilename: "{app}\Raven.ico"
Name: "{autodesktop}\Raven"; Filename: "{app}\Raven.exe"; IconFilename: "{app}\Raven.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\Raven.exe"; Description: "{cm:LaunchProgram,Raven}"; Flags: nowait postinstall skipifsilent

[Code]
var
  ConfigFile: String;

procedure InitializeWizard;
begin
  ConfigFile := ExpandConstant('{localappdata}\Raven\.env');
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Lines: TArrayOfString;
begin
  if (CurStep <> ssPostInstall) or FileExists(ConfigFile) or
     FileExists(ExpandConstant('{localappdata}\Eagle Web\.env')) then exit;
  SetArrayLength(Lines, 3);
  Lines[0] := 'HOST=127.0.0.1';
  Lines[1] := 'PORT=4178';
  Lines[2] := 'RAVEN_FIRST_RUN_SETUP=true';
  ForceDirectories(ExtractFileDir(ConfigFile));
  if not SaveStringsToUTF8FileWithoutBOM(ConfigFile, Lines, False) then
    RaiseException('无法保存配置文件 ' + ConfigFile);
end;
