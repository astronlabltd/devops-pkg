# Host settings the runners need. bootstrap.sh installs this as /etc/nixos/gh-runners.nix.
{
  # A sleeping machine takes no jobs.
  systemd.targets.sleep.enable = false;
  systemd.targets.suspend.enable = false;
  systemd.targets.hibernate.enable = false;
  systemd.targets.hybrid-sleep.enable = false;

  virtualisation.docker.enable = true;
  users.users.xoxo.extraGroups = [ "docker" ];

  # Optional Wake-on-LAN (see wake.sh); check the interface name first.
  # networking.interfaces.eno1.wakeOnLan.enable = true;
}
