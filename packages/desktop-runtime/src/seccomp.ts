/**
 * Seccomp allowlist for desktops, closely following Docker's default profile
 * for a container without capabilities. Anything not listed returns ENOSYS.
 *
 * Differences from Docker's default:
 *  - `allowUserns` permits user/PID/network namespaces and chroot, which
 *    Chromium's sandbox needs. Mount, UTS, IPC and cgroup namespaces and all
 *    mount syscalls stay blocked.
 *  - Sockets are limited to unix, IPv4, IPv6 and netlink without netfilter, as
 *    raw packet and nftables access inside a user namespace has been a common
 *    source of kernel escapes.
 *  - 32-bit syscall ABIs are not allowed.
 */
const ALLOWED = `
accept accept4 access adjtimex alarm arch_prctl bind brk cachestat capget capset chdir chmod chown
clock_adjtime clock_getres clock_gettime clock_nanosleep close close_range connect copy_file_range
creat dup dup2 dup3 epoll_create epoll_create1 epoll_ctl epoll_ctl_old epoll_pwait epoll_pwait2
epoll_wait epoll_wait_old eventfd eventfd2 execve execveat exit exit_group faccessat faccessat2
fadvise64 fallocate fanotify_mark fchdir fchmod fchmodat fchmodat2 fchown fchownat fcntl fdatasync
fgetxattr flistxattr flock fork fremovexattr fsetxattr fstat fstatfs fsync ftruncate futex
futex_requeue futex_wait futex_waitv futex_wake futimesat get_robust_list get_thread_area getcpu
getcwd getdents getdents64 getegid geteuid getgid getgroups getitimer getpeername getpgid getpgrp
getpid getppid getpriority getrandom getresgid getresuid getrlimit getrusage getsid getsockname
getsockopt gettid gettimeofday getuid getxattr inotify_add_watch inotify_init inotify_init1
inotify_rm_watch io_cancel io_destroy io_getevents io_pgetevents io_setup io_submit ioctl
ioprio_get ioprio_set kill landlock_add_rule landlock_create_ruleset landlock_restrict_self lchown
lgetxattr link linkat listen listxattr llistxattr lremovexattr lseek lsetxattr lstat madvise
map_shadow_stack membarrier memfd_create memfd_secret mincore mkdir mkdirat mknod mknodat mlock
mlock2 mlockall mmap modify_ldt mprotect mq_getsetattr mq_notify mq_open mq_timedreceive
mq_timedsend mq_unlink mremap mseal msgctl msgget msgrcv msgsnd msync munlock munlockall munmap
name_to_handle_at nanosleep newfstatat open openat openat2 pause pidfd_getfd pidfd_open
pidfd_send_signal pipe pipe2 pkey_alloc pkey_free pkey_mprotect poll ppoll prctl pread64 preadv
preadv2 prlimit64 process_mrelease process_vm_readv process_vm_writev pselect6 ptrace pwrite64
pwritev pwritev2 read readahead readlink readlinkat readv recvfrom recvmmsg recvmsg
remap_file_pages removexattr rename renameat renameat2 restart_syscall riscv_hwprobe rmdir rseq
rt_sigaction rt_sigpending rt_sigprocmask rt_sigqueueinfo rt_sigreturn rt_sigsuspend
rt_sigtimedwait rt_tgsigqueueinfo sched_get_priority_max sched_get_priority_min sched_getaffinity
sched_getattr sched_getparam sched_getscheduler sched_rr_get_interval sched_setaffinity
sched_setattr sched_setparam sched_setscheduler sched_yield seccomp select semctl semget semop
semtimedop sendfile sendmmsg sendmsg sendto set_robust_list set_thread_area set_tid_address setfsgid
setfsuid setgid setgroups setitimer setpgid setpriority setregid setresgid setresuid setreuid
setrlimit setsid setsockopt setuid setxattr shmat shmctl shmdt shmget shutdown sigaltstack signalfd
signalfd4 socketpair splice stat statfs statx symlink symlinkat sync sync_file_range syncfs sysinfo
tee tgkill time timer_create timer_delete timer_getoverrun timer_gettime timer_settime
timerfd_create timerfd_gettime timerfd_settime times tkill truncate umask uname unlink unlinkat
utime utimensat utimes vfork vmsplice wait4 waitid write writev
`
  .trim()
  .split(/\s+/);

const ALLOW = "SCMP_ACT_ALLOW";
const EQ = "SCMP_CMP_EQ";
const NE = "SCMP_CMP_NE";
const MASKED_EQ = "SCMP_CMP_MASKED_EQ";

const CLONE_NEWNS = 0x0002_0000;
const CLONE_NEWCGROUP = 0x0200_0000;
const CLONE_NEWUTS = 0x0400_0000;
const CLONE_NEWIPC = 0x0800_0000;
const CLONE_NEWUSER = 0x1000_0000;
const CLONE_NEWPID = 0x2000_0000;
const CLONE_NEWNET = 0x4000_0000;
const NEVER = CLONE_NEWNS | CLONE_NEWCGROUP | CLONE_NEWUTS | CLONE_NEWIPC;
const ANY_NAMESPACE = NEVER | CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWNET;

const AF_UNIX = 1;
const AF_INET = 2;
const AF_INET6 = 10;
const AF_NETLINK = 16;
const NETLINK_NETFILTER = 12;

interface Rule {
  names: string[];
  action: string;
  args?: { index: number; value: number; valueTwo?: number; op: string }[];
}

const withoutFlags = (names: string[], mask: number): Rule => ({
  names,
  action: ALLOW,
  args: [{ index: 0, value: mask, valueTwo: 0, op: MASKED_EQ }],
});

export function seccompProfile(options: { allowUserns: boolean }) {
  const syscalls: Rule[] = [
    { names: ALLOWED, action: ALLOW },
    ...[0x0, 0x8, 0x20000, 0x20008, 0xffffffff].map((value) => ({
      names: ["personality"],
      action: ALLOW,
      args: [{ index: 0, value, op: EQ }],
    })),
    ...[AF_UNIX, AF_INET, AF_INET6].map((value) => ({
      names: ["socket"],
      action: ALLOW,
      args: [{ index: 0, value, op: EQ }],
    })),
    {
      names: ["socket"],
      action: ALLOW,
      args: [
        { index: 0, value: AF_NETLINK, op: EQ },
        { index: 2, value: NETLINK_NETFILTER, op: NE },
      ],
    },
    // clone3 hides its flags behind a pointer, so it stays ENOSYS and libc
    // falls back to clone.
    withoutFlags(["clone"], options.allowUserns ? NEVER : ANY_NAMESPACE),
  ];
  if (options.allowUserns) {
    syscalls.push(withoutFlags(["unshare"], NEVER), { names: ["chroot"], action: ALLOW });
  }
  return {
    defaultAction: "SCMP_ACT_ERRNO",
    defaultErrnoRet: 38, // ENOSYS
    archMap: [
      { architecture: "SCMP_ARCH_X86_64", subArchitectures: [] },
      { architecture: "SCMP_ARCH_AARCH64", subArchitectures: [] },
    ],
    syscalls,
  };
}
