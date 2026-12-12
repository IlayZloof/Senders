# Fails if the iOS Fastfile could let CI create signing certificates or profiles, or let Xcode
# manage signing in the cloud (docs/native-apps.md, "iOS signing in CI"). Run by ios-release.yml
# before fastlane:  ruby scripts/check-ios-signing-guard.rb ios/App/fastlane/Fastfile
# Full-line comments (# ...) are ignored, so the Fastfile may mention these names in comments.
# Copied from Freestyle (fs-ios-signing scripts/check-ios-signing-guard.rb, commit 5604069); keep the two in sync.
path = ARGV.fetch(0, "ios/App/fastlane/Fastfile")
lines = File.readlines(path).map(&:chomp)
code = lines.map { |l| l.lstrip.start_with?("#") ? "" : l }.join("\n")
# Same text with the contents of "..." / '...' literals blanked (line numbers kept), so prose in
# messages ("sigh returned ...") is not taken for a call. Flags are checked on `code`, because
# they live inside strings (xcargs, export options).
calls = code.gsub(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/) { |s| s[0] + " " * (s.size - 2) + s[-1] }

problems = []

flag_checks = {
  /-allowProvisioningUpdates/ => "xcodebuild -allowProvisioningUpdates (cloud-managed signing creates certificates)",
  /-authenticationKey(Path|ID|IssuerID)/ => "xcodebuild App Store Connect auth flags",
  /signingStyle\W+automatic/i => "export option signingStyle automatic",
  /use_automatic_signing:\s*true/ => "update_code_signing_settings(use_automatic_signing: true)",
  /CODE_SIGN_STYLE\s*=\s*Automatic/i => "CODE_SIGN_STYLE=Automatic"
}
call_checks = {
  /\benable_automatic_code_signing\b/ => "enable_automatic_code_signing",
  /\bget_certificates\b/ => "get_certificates (creates certificates)",
  /(?<![.\w])cert\b\s*(\(|$|\w)/ => "cert (alias of get_certificates)",
  /\bregister_devices?\b/ => "register_devices",
  /(?<![.\w])(produce|create_app_online)\b/ => "produce / create_app_online"
}
[[flag_checks, code], [call_checks, calls]].each do |checks, text|
  checks.each do |re, what|
    text.each_line.with_index(1) do |l, n|
      problems << "line #{n}: #{what}" if l =~ re
    end
  end
end

# Calls that are allowed only with readonly: true. Arguments are taken up to the matching ")"
# (or to the end of the line for a call without parentheses).
def call_args(code, start)
  i = start
  i += 1 while i < code.size && code[i] =~ /[ \t]/
  return code[start...(code.index("\n", start) || code.size)] unless code[i] == "("

  depth = 0
  j = i
  while j < code.size
    depth += 1 if code[j] == "("
    depth -= 1 if code[j] == ")"
    break if depth.zero?
    j += 1
  end
  code[i..j]
end

{
  "match / sync_code_signing" => /(?<![.\w])(match|sync_code_signing)\b/,
  "get_provisioning_profile / sigh" => /(?<![.\w])(get_provisioning_profile|sigh)\b(?=\s*(\(|$|\w))/
}.each do |what, re|
  calls.to_enum(:scan, re).each do
    m = Regexp.last_match
    args = call_args(calls, m.end(0))
    next if args =~ /\breadonly:\s*true\b/

    line = calls[0...m.begin(0)].count("\n") + 1
    problems << "line #{line}: #{what} without readonly: true"
  end
end

if problems.empty?
  puts "OK: #{path} cannot create signing certificates or profiles."
else
  problems.uniq.each { |p| puts "::error file=#{path}::#{p}" }
  puts "#{path} must never create signing certificates or profiles (docs/native-apps.md, \"iOS signing in CI\")."
  exit 1
end
